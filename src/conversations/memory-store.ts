import { ContextLimits, LOW_CONTEXT } from '../context-limits';
import {
  MAX_CACHED_IMAGES_PER_CONVERSATION,
  MAX_MEMORY_FILE_BYTES,
  MAX_MEMORY_ID_CHARS,
  MEMORY_CLEANUP_INTERVAL_MS,
  MEMORY_COMPACTION_RETRY_MS,
  MEMORY_RETENTION_MS,
  MIN_MEMORY_TOKEN_LIMIT
} from '../limit';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ConversationMessage, OutgoingMessage } from '../messagers/interface';
import { countTokens, limitTextTokens } from '../models/tokens';
import { ConversationMemory, MemoryNote, MemoryNoteKind, MemoryUpdates, SentReply } from './interface';
import { compactionBatch, fittingMemory, timestamp } from './memory-budget';
import { expandMemoryFile, memoryTokens, serializeMemoryFile } from './memory-format';
import { isBoolean, isRecord, isString } from '../type-guards';

export type MemoryCompactor = (older: ConversationMemory, summaryTokens: number) => Promise<string>;

function isTimestamp(value: unknown): value is string {
  return isString(value) && Number.isFinite(Date.parse(value));
}

/** Keeps cache links bounded and supports memory files written before image generation. */
function imageIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > MAX_CACHED_IMAGES_PER_CONVERSATION ||
    !value.every((id: unknown) => isString(id) && id.length > 0 && id.length <= MAX_MEMORY_ID_CHARS)) {
    throw new Error('Invalid stored reply image IDs.');
  }
  return [...new Set(value as string[])];
}

/** Parses only supported fields; expiry is always derived from source time. */
export function parseMemoryFile(raw: unknown): ConversationMemory {
  const value = expandMemoryFile(raw);
  if (!isRecord(value) || (value.version !== 1 && value.version !== 2) || !Array.isArray(value.notes) || !Array.isArray(value.replies)) {
    throw new Error('Expected a version 1 or 2 conversation memory file.');
  }
  const expiring = value.version === 2 && value.expiring === true;
  const notes = value.notes.map((note: unknown): MemoryNote => {
    if (!isRecord(note) || !isString(note.id) || note.id.length > MAX_MEMORY_ID_CHARS ||
      !isString(note.kind) || !['summary', 'fact', 'question', 'inference'].includes(note.kind) ||
      !isString(note.text) || !isTimestamp(note.sourceTimestamp)) {
      throw new Error('Invalid stored memory note.');
    }
    return {
      id: note.id,
      kind: note.kind as MemoryNoteKind,
      text: note.text,
      sourceTimestamp: note.sourceTimestamp,
      ...(expiring || note.expiresAt !== undefined ? { expiresAt: new Date(Date.parse(note.sourceTimestamp) + MEMORY_RETENTION_MS).toISOString() } : {})
    };
  });
  const replies = value.replies.map((reply: unknown): SentReply => {
    if (!isRecord(reply) || !isString(reply.id) || reply.id.length > MAX_MEMORY_ID_CHARS ||
      !isString(reply.text) || !isTimestamp(reply.sentAt) ||
      (reply.channel !== undefined && !isString(reply.channel)) ||
      (reply.direct !== undefined && !isBoolean(reply.direct))) {
      throw new Error('Invalid stored sent reply.');
    }
    return {
      id: reply.id,
      text: reply.text,
      ...(reply.imageIds !== undefined ? { imageIds: imageIds(reply.imageIds) } : {}),
      sentAt: reply.sentAt,
      ...(expiring || reply.expiresAt !== undefined ? { expiresAt: new Date(Date.parse(reply.sentAt) + MEMORY_RETENTION_MS).toISOString() } : {}),
      channel: reply.channel,
      direct: reply.direct
    };
  });
  return { notes, replies };
}

/** Apply the old expiry before making surviving entries permanent, including on upgrade. */
function prune(memory: ConversationMemory, now: number, expiring: boolean, tokenLimit?: number): ConversationMemory {
  function retain<T extends MemoryNote | SentReply>(entries: readonly T[]): T[] {
    const kept: T[] = [];
    for (const entry of entries) {
      const time = timestamp(entry);
      if (time > now || ((expiring || entry.expiresAt !== undefined) && time + MEMORY_RETENTION_MS <= now)) {
        continue;
      }
      if (expiring === (entry.expiresAt !== undefined)) {
        kept.push(entry);
      } else if (expiring) {
        kept.push({ ...entry, expiresAt: new Date(time + MEMORY_RETENTION_MS).toISOString() });
      } else {
        const copy = { ...entry };
        delete copy.expiresAt;
        kept.push(copy);
      }
    }
    return kept.sort((a, b) => timestamp(a) - timestamp(b));
  }
  const notes = retain(memory.notes);
  const replies = retain(memory.replies);
  return tokenLimit === undefined ? { notes, replies } :
    fittingMemory({ notes, replies }, candidate => memoryTokens(candidate) <= tokenLimit);
}

/** Owns per-conversation memory files and serializes pruning with atomic writes. */
export class ConversationMemoryStore {
  private readonly directory: string;
  private operations: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private readonly tokenLimits = new Map<string, number>();
  private readonly compactionRetryAt = new Map<string, number>();

  public constructor(configDir: string, private readonly limits: ContextLimits = LOW_CONTEXT) {
    this.directory = path.join(configDir, 'conversations');
  }

  /** Preserve recent entries verbatim and summarize only the older portion, including sent replies. */
  private async fit(filePath: string, input: ConversationMemory, limit: number, compact?: MemoryCompactor): Promise<ConversationMemory> {
    const now = Date.now();
    if (this.limits.mode === 'low') {
      return prune(input, now, true, limit);
    }
    const memory = prune(input, now, false);
    const threshold = Math.ceil(limit * 0.95);
    if (!compact || now < (this.compactionRetryAt.get(filePath) ?? 0) || memoryTokens(memory) < threshold) {
      return memory;
    }
    const recent = prune(memory, now, false, Math.floor(limit / 2));
    const older = {
      notes: memory.notes.slice(0, memory.notes.length - recent.notes.length),
      replies: memory.replies.slice(0, memory.replies.length - recent.replies.length)
    };
    const earliest = Math.min(...[older.notes[0], older.replies[0]].filter(Boolean).map(timestamp));
    const summary: MemoryNote = {
      id: `note:${randomBytes(9).toString('base64url')}`, kind: 'summary', sourceTimestamp: new Date(earliest).toISOString(), text: ''
    };
    const result = { notes: [summary, ...recent.notes], replies: recent.replies };
    // For very small explicit limits, reserve room for the summary's own metadata first.
    if (memoryTokens(result) + 8 >= threshold) {
      older.notes = [...memory.notes];
      older.replies = [...memory.replies];
      result.notes = [summary];
      result.replies = [];
    }
    // A history summary covers many turns and needs more room than a single proposed note.
    const summaryLimit = this.limits.mode === 'high' ? 8_000 : 16_000;
    const budget = Math.max(1, Math.min(summaryLimit, Math.floor(limit / 4),
      threshold - memoryTokens(result) - 8));
    try {
      // A smaller input cap after restart can leave more history than a single request can fit.
      const { batch, remainder } = compactionBatch(older, budget, this.limits.modelInputTokens);
      const batchStart = Math.min(...[batch.notes[0], batch.replies[0]].filter(Boolean).map(timestamp));
      summary.sourceTimestamp = new Date(batchStart).toISOString();
      const text = (await compact(batch, budget)).trim();
      if (!text) {
        throw new Error('Empty memory summary.');
      }
      summary.text = text;
      if (countTokens(text) > budget || memoryTokens(result) >= threshold) {
        throw new Error('Memory summary exceeds the available budget.');
      }
      result.notes = [summary, ...remainder.notes, ...result.notes.slice(1)].sort((a, b) => timestamp(a) - timestamp(b));
      result.replies = [...remainder.replies, ...result.replies];
      this.compactionRetryAt.delete(filePath);
      return result;
    } catch (error) {
      // Never replace the source material with a partial/failed summary. A later turn can retry.
      const failedAt = Date.now();
      for (const [key, retryAt] of this.compactionRetryAt) {
        if (retryAt <= failedAt) {
          this.compactionRetryAt.delete(key);
        }
      }
      this.compactionRetryAt.set(filePath, failedAt + MEMORY_COMPACTION_RETRY_MS);
      console.warn('[memory] compaction failed, preserving original entries:', error);
      return memory;
    }
  }

  /** Migrate all legacy files before any adapter starts, including inactive conversations. */
  public async start(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.cleanup();
    if (this.limits.mode !== 'low') {
      // Persistent text has no timed cleanup. Its pipeline owns compaction.
      return;
    }
    this.timer = setInterval(() => {
      void this.cleanup().catch((error: unknown) => console.error('[memory] cleanup failed:', error));
    }, MEMORY_CLEANUP_INTERVAL_MS);
    this.timer.unref();
  }

  public async close(): Promise<void> {
    clearInterval(this.timer);
    await this.operations;
  }

  /** Fit a read-only view for summaries without compacting or rewriting the conversation. */
  public snapshot(key: string, tokenLimit = this.limits.memoryTokenLimit): Promise<ConversationMemory> {
    return this.run(async () => {
      const memory = await this.read(this.filePath(key));
      return prune(memory, Date.now(), this.limits.mode === 'low', tokenLimit);
    });
  }

  /** Loads and prunes context before any model can see it. */
  public load(key: string, tokenLimit = this.limits.memoryTokenLimit, compact?: MemoryCompactor): Promise<ConversationMemory> {
    return this.run(async () => {
      const filePath = this.registerLimit(key, tokenLimit);
      const previous = await this.read(filePath);
      const memory = await this.fit(filePath, previous, tokenLimit, compact);
      if (JSON.stringify(memory) !== JSON.stringify(previous)) {
        await this.write(filePath, memory);
      }
      return prune(memory, Date.now(), this.limits.mode === 'low', tokenLimit);
    });
  }

  /** Applies model proposals while deriving every expiry from validated sources. */
  public update(key: string, updates: MemoryUpdates, messages: readonly ConversationMessage[], tokenLimit = this.limits.memoryTokenLimit, compact?: MemoryCompactor): Promise<void> {
    return this.run(async () => {
      const now = Date.now();
      const filePath = this.registerLimit(key, tokenLimit);
      const expiring = this.limits.mode === 'low';
      const memory = prune(await this.read(filePath), now, expiring, expiring ? tokenLimit : undefined);
      const sources = new Map<string, number>();
      for (const note of memory.notes) {
        sources.set(note.id, Date.parse(note.sourceTimestamp));
      }
      for (const reply of memory.replies) {
        sources.set(reply.id, Date.parse(reply.sentAt));
      }
      for (const message of messages) {
        if (message.id !== undefined && isTimestamp(message.timestamp)) {
          sources.set(message.id, Math.min(now, Date.parse(message.timestamp)));
        }
      }
      const forgotten = new Set(updates.forget);
      const notes = memory.notes.filter((note) => !forgotten.has(note.id));
      for (const proposal of updates.notes) {
        const timestamps = proposal.sourceIds.map((id) => sources.get(id));
        if (timestamps.length === 0 || timestamps.some((timestamp) => timestamp === undefined)) {
          console.warn('[memory] discarded note with unknown sources.');
          continue;
        }
        const sourceTime = Math.min(...timestamps as number[]);
        if (expiring && sourceTime + MEMORY_RETENTION_MS <= now) {
          continue;
        }
        const text = limitTextTokens(proposal.text, this.limits.memoryNoteTokens);
        const duplicate = notes.find((note) => note.kind === proposal.kind && note.text === text) ??
          memory.notes.find((note) => note.kind === proposal.kind && note.text === text);
        // Repeated snapshots cannot refresh an identical note's original age.
        const originalTime = Math.min(sourceTime, duplicate ? Date.parse(duplicate.sourceTimestamp) : sourceTime);
        const note: MemoryNote = {
          id: duplicate?.id ?? `note:${randomBytes(9).toString('base64url')}`,
          kind: proposal.kind,
          text,
          sourceTimestamp: new Date(originalTime).toISOString(),
          ...(expiring ? { expiresAt: new Date(originalTime + MEMORY_RETENTION_MS).toISOString() } : {})
        };
        const index = duplicate === undefined ? -1 : notes.indexOf(duplicate);
        if (index >= 0) {
          notes[index] = note;
        } else {
          notes.push(note);
        }
      }
      await this.write(filePath, await this.fit(filePath, { notes, replies: memory.replies }, tokenLimit, compact));
    });
  }

  /** Called only after the adapter confirms successful delivery. */
  public recordReply(key: string, reply: OutgoingMessage, tokenLimit = this.limits.memoryTokenLimit, compact?: MemoryCompactor): Promise<void> {
    return this.run(async () => {
      const now = Date.now();
      const filePath = this.registerLimit(key, tokenLimit);
      const expiring = this.limits.mode === 'low';
      const memory = prune(await this.read(filePath), now, expiring, expiring ? tokenLimit : undefined);
      const sent: SentReply = {
        id: `reply:${randomBytes(9).toString('base64url')}`,
        text: reply.music ? '[Generated music]' : reply.images?.length ? `[Generated ${reply.images.length} image(s)]${reply.text ? ` ${reply.text}` : ''}` : reply.text,
        ...(reply.imageIds !== undefined ? { imageIds: imageIds(reply.imageIds) } : {}),
        sentAt: new Date(now).toISOString(),
        ...(expiring ? { expiresAt: new Date(now + MEMORY_RETENTION_MS).toISOString() } : {}),
        channel: reply.channel,
        direct: reply.direct
      };
      await this.write(filePath, await this.fit(filePath, { notes: memory.notes, replies: [...memory.replies, sent] }, tokenLimit, compact));
    });
  }

  private filePath(key: string): string {
    return path.join(this.directory, `${createHash('sha256').update(key).digest('hex')}.json`);
  }

  /** Runtime conversation identity selects its pipeline's budget, not a global limit. */
  private registerLimit(key: string, tokenLimit: number): string {
    if (!Number.isInteger(tokenLimit) || tokenLimit < MIN_MEMORY_TOKEN_LIMIT || tokenLimit > this.limits.maxMemoryTokenLimit) {
      throw new RangeError(`Memory token limit must be between ${MIN_MEMORY_TOKEN_LIMIT} and ${this.limits.maxMemoryTokenLimit}.`);
    }
    const filePath = this.filePath(key);
    if (this.limits.mode === 'low') {
      this.tokenLimits.set(filePath, tokenLimit);
    }
    return filePath;
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(operation);
    this.operations = task.then(() => {}, () => {});
    return task;
  }

  private async read(filePath: string): Promise<ConversationMemory> {
    return (await this.readVersioned(filePath)).memory;
  }

  private async readVersioned(filePath: string): Promise<{ memory: ConversationMemory; legacy: boolean }> {
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > MAX_MEMORY_FILE_BYTES) {
        throw new Error(`Conversation memory file exceeds ${MAX_MEMORY_FILE_BYTES} bytes.`);
      }
      const raw: unknown = JSON.parse(await fs.readFile(filePath, 'utf8'));
      return { memory: parseMemoryFile(raw), legacy: isRecord(raw) && raw.version === 1 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { memory: { notes: [], replies: [] }, legacy: false };
      }
      throw error;
    }
  }

  /** Same-directory rename prevents readers from seeing a partially written JSON file. */
  private async write(filePath: string, memory: ConversationMemory): Promise<void> {
    if (memory.notes.length === 0 && memory.replies.length === 0) {
      await fs.rm(filePath, { force: true });
      return;
    }
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    const json = serializeMemoryFile(memory, this.limits.mode === 'low');
    if (Buffer.byteLength(json) > MAX_MEMORY_FILE_BYTES) {
      throw new Error('Conversation memory exceeds the file size limit.');
    }
    try {
      await fs.writeFile(temporary, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, filePath);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  /** Port legacy histories in the same pass as retention, without an extra directory scan. */
  private async migrateAndPruneFile(filePath: string, now: number): Promise<void> {
    const { memory: previous, legacy } = await this.readVersioned(filePath);
    const expiring = this.limits.mode === 'low';
    if (!expiring && !previous.notes.some(note => note.expiresAt) && !previous.replies.some(reply => reply.expiresAt)) {
      if (legacy) {
        await this.write(filePath, previous);
      }
      return;
    }
    // Hashed filenames do not reveal their pipeline before the first turn.
    // Preserve larger memories at startup and enforce the owning limit on load.
    const limit = expiring ? this.tokenLimits.get(filePath) ?? this.limits.maxMemoryTokenLimit : undefined;
    const memory = prune(previous, now, expiring, limit);
    if (legacy || (memory.notes.length === 0 && memory.replies.length === 0) ||
      JSON.stringify(memory) !== JSON.stringify(previous)) {
      await this.write(filePath, memory);
    }
  }

  private cleanup(): Promise<void> {
    return this.run(async () => {
      const now = Date.now();
      const entries = await fs.readdir(this.directory, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name)) {
          const filePath = path.join(this.directory, entry.name);
          try {
            await this.migrateAndPruneFile(filePath, now);
          } catch (error) {
            // Preserve malformed files for inspection; one bad file cannot stop startup.
            console.warn(`[memory] unable to migrate or prune ${filePath}:`, error);
          }
        }
      }
    });
  }
}
