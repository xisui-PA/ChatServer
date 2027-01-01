import type { ConversationMemory, MemoryUpdates } from './interface';
import { countTokens } from '../models/tokens';
import { localTimestamp } from '../local-time';
import { isRecord, isString } from '../type-guards';

export const MEMORY_LAYOUT = 'Memory uses server-local time with UTC offsets. notes are [id,kind,sourceTime,text] and confirmed replies are [id,sentTime,text,optional details]. Note and reply IDs are temporary. Omit them from saved text.';

/** Share the row layout, while keeping durable IDs and exact timestamps off the model wire. */
function rows(memory: ConversationMemory, forModel: boolean) {
  const first = memory.replies[0]?.channel;
  const channel = first !== undefined && memory.replies.every(reply => reply.channel === first) ? first : undefined;
  const time = (iso: string) => forModel
    ? localTimestamp(new Date(iso), 'seconds').replace('T', ' ') : Date.parse(iso);
  return {
    ...(channel === undefined ? {} : { channel }),
    notes: memory.notes.map((note, i) => [forModel ? `note:${i}` : note.id, note.kind, time(note.sourceTimestamp), note.text]),
    replies: memory.replies.map((reply, i) => {
      const row = [forModel ? `reply:${i}` : reply.id, time(reply.sentAt), reply.text];
      const ownChannel = channel === undefined ? reply.channel : undefined;
      if (ownChannel === undefined && reply.direct === undefined && reply.imageIds === undefined) {
        return row;
      }
      return [...row, {
        ...(ownChannel === undefined ? {} : { channel: ownChannel }),
        ...(reply.direct === undefined ? {} : { direct: reply.direct }),
        ...(reply.imageIds === undefined ? {} : { imageIds: reply.imageIds })
      }];
    })
  };
}

export function modelMemory(memory: ConversationMemory) {
  return rows(memory, true);
}

/** Every memory threshold counts the same JSON that filters and repliers see. */
export function memoryTokens(memory: ConversationMemory): number {
  return countTokens(JSON.stringify(modelMemory(memory)));
}

/** Resolve aliases against the fitted view, which may contain only a suffix of the file. */
export function resolveMemoryIds(updates: MemoryUpdates, visible: ConversationMemory | undefined,
  sourceMessageIds: ReadonlySet<string>): MemoryUpdates {
  const resolveAlias = (id: string): string | undefined => {
    const match = /^(note|reply):(0|[1-9]\d*)$/.exec(id);
    if (!match) {
      return undefined;
    }
    const entries = match[1] === 'note' ? visible?.notes : visible?.replies;
    return entries?.[Number(match[2])]?.id;
  };
  return {
    // Dropping only an invalid source could change the note's original age.
    notes: updates.notes.flatMap(note => {
      const sourceIds = note.sourceIds.map(id => sourceMessageIds.has(id) ? id : resolveAlias(id));
      return sourceIds.every(isString) ? [{ ...note, sourceIds }] : [];
    }),
    forget: updates.forget.filter(id => id.startsWith('note:')).map(resolveAlias).filter(isString)
  };
}

/** V2 stores expiry policy once per file. Expiry is derived from the original millisecond time. */
export function serializeMemoryFile(memory: ConversationMemory, expiring: boolean): string {
  return JSON.stringify({ version: 2, expiring: expiring || undefined, ...rows(memory, false) }) + '\n';
}

function isoTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new Error('Invalid stored memory timestamp.');
  }
  return new Date(value).toISOString();
}

/** Expand compact rows before the shared field validation used for both file versions. */
export function expandMemoryFile(value: unknown): unknown {
  if (!isRecord(value) || value.version !== 2) {
    return value;
  }
  if (!Array.isArray(value.notes) || !Array.isArray(value.replies) ||
    (value.expiring !== undefined && typeof value.expiring !== 'boolean') ||
    (value.channel !== undefined && !isString(value.channel))) {
    throw new Error('Invalid version 2 conversation memory file.');
  }
  const notes = value.notes.map((row: unknown) => {
    if (!Array.isArray(row) || row.length !== 4) {
      throw new Error('Invalid stored memory note row.');
    }
    return { id: row[0], kind: row[1], sourceTimestamp: isoTime(row[2]), text: row[3] };
  });
  const replies = value.replies.map((row: unknown) => {
    if (!Array.isArray(row) || (row.length !== 3 && row.length !== 4) || (row.length === 4 && !isRecord(row[3]))) {
      throw new Error('Invalid stored reply row.');
    }
    const details: Record<string, unknown> = row[3] ?? {};
    return { id: row[0], sentAt: isoTime(row[1]), text: row[2], imageIds: details.imageIds,
      channel: details.channel === undefined ? value.channel : details.channel, direct: details.direct };
  });
  return { version: 2, expiring: value.expiring, notes, replies };
}
