import { LOW_CONTEXT } from '../context-limits';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MAX_CACHED_VIDEOS_PER_CONVERSATION, MAX_MEMORY_ID_CHARS,
  MAX_MEDIA_BYTES, MAX_VIDEO_CACHE_BYTES, MAX_VIDEO_CACHE_FILE_BYTES, MAX_VIDEO_DURATION_SECONDS,
  MEMORY_CLEANUP_INTERVAL_MS, MEMORY_RETENTION_MS
} from '../limit';
import { MAX_VIDEO_TRANSCRIPT_FILE_BYTES } from '../limit';
import { validVideoTranscript, VideoTranscript } from '../models/video-transcript';
import type { VideoVisualBounds } from '../models/video-frames';
import { ConversationMessage, IncomingVideo, VideoFile, VideoLoadResult, VideoSource } from '../messagers/interface';
import { MediaUnavailableError } from '../messagers/media';
import { boundedText } from '../models/input-budget';
import { isRecord, isString } from '../type-guards';

export interface CachedVideoReference extends Partial<VideoVisualBounds> {
  id: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  timestamp: string;
  expiresAt: string;
  durationSeconds?: number;
}

export interface CachedVideo extends CachedVideoReference {
  video: IncomingVideo;
}

/** Account/conversation-bound access; no transport references or file paths enter model JSON. */
export interface ConversationVideoAccess {
  list(): Promise<readonly CachedVideoReference[]>;
  remember(source: ConversationMessage): Promise<void>;
  get(id: string, fallback?: IncomingVideo): Promise<CachedVideo | undefined>;
  recordDuration(id: string, durationSeconds: number, visualBounds?: VideoVisualBounds): Promise<void>;
  getTranscript(id: string, cacheKey: string): Promise<VideoTranscript | undefined>;
  saveTranscript(id: string, cacheKey: string, transcript: VideoTranscript): Promise<void>;
}

interface StoredVideo extends CachedVideoReference {
  source?: VideoSource;
  byteLength?: number;
  transcriptKey?: string;
  transcriptBytes?: number;
}

type RestoreVideo = (source: VideoSource) => IncomingVideo | undefined;

function validId(value: unknown): value is string {
  return isString(value) && value.length > 0 && value.length <= MAX_MEMORY_ID_CHARS;
}

function validSource(value: unknown): value is VideoSource {
  return isRecord(value) && value.type === 'wechat' && validId(value.accountId) &&
    validId(value.username) && validId(value.messageId);
}

function validVisualBounds(duration: number | undefined, start: unknown, end: unknown): boolean {
  return typeof start === 'number' && Number.isFinite(start) && start >= 0 &&
    typeof end === 'number' && Number.isFinite(end) && end > start && duration !== undefined && end <= duration;
}

function reference(video: StoredVideo): CachedVideoReference {
  return {
    id: video.id, messageId: video.messageId, senderId: video.senderId, senderName: video.senderName,
    timestamp: video.timestamp, expiresAt: video.expiresAt, durationSeconds: video.durationSeconds,
    visualStartSeconds: video.visualStartSeconds, visualEndSeconds: video.visualEndSeconds
  };
}

/** Retains playback independently of frame eviction, with the same original-source expiry as images. */
export class ConversationVideoStore {
  private readonly directory: string;
  private operations: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;

  public constructor(configDir: string, private readonly limits = LOW_CONTEXT) {
    this.directory = path.join(configDir, 'conversations');
  }

  public async start(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.cleanup();
    this.timer = setInterval(() => {
      void this.cleanup().catch((error: unknown) => console.error('[videos] cleanup failed:', error));
    }, MEMORY_CLEANUP_INTERVAL_MS);
    this.timer.unref();
  }

  public async close(): Promise<void> {
    clearInterval(this.timer);
    await this.operations;
  }

  public forConversation(key: string, restore?: RestoreVideo, canRead?: (senderId: string) => boolean): ConversationVideoAccess {
    const prefix = createHash('sha256').update(key).digest('hex');
    // A truncated legacy label cannot establish the sender's identity for a restricted turn.
    const visible = (video: StoredVideo) => !canRead || (!video.senderId.endsWith('\n[truncated]') && canRead(video.senderId));
    return {
      list: () => this.run(async () => Object.values(await this.read(prefix)).filter(visible).map(reference)),
      remember: (source) => this.run(async () => {
        if (!source.video || !validId(source.id) || !validId(source.video.id)) {
          throw new Error('Cached videos need valid video and source message IDs.');
        }
        if (source.video.source !== undefined && !validSource(source.video.source)) {
          throw new Error('Invalid video transport reference.');
        }
        const now = Date.now();
        const timestamp = Math.min(now, Date.parse(source.timestamp ?? new Date(now).toISOString()));
        if (!Number.isFinite(timestamp) || timestamp + MEMORY_RETENTION_MS <= now) {
          return;
        }
        const videos = await this.read(prefix);
        // Neither repeated inspection nor re-registration extends the original lifetime.
        const previous = videos[source.video.id];
        if (previous) {
          if (previous.messageId === source.id && previous.senderId.endsWith('\n[truncated]') && previous.senderId !== source.senderId) {
            previous.senderId = source.senderId;
            await this.write(prefix, videos);
          }
          return;
        }
        videos[source.video.id] = {
          id: source.video.id, messageId: source.id,
          senderId: source.senderId,
          senderName: source.senderName ? boundedText(source.senderName, this.limits.senderNameTokens) : undefined,
          timestamp: new Date(timestamp).toISOString(), expiresAt: new Date(timestamp + MEMORY_RETENTION_MS).toISOString(),
          source: source.video.source
        };
        await this.write(prefix, videos);
      }),
      get: async (id, fallback) => {
        const stored = await this.run(async () => (await this.read(prefix))[id]);
        if (!stored || !visible(stored)) {
          return undefined;
        }
        return { ...reference(stored), video: {
          id, source: stored.source,
          load: (signal) => this.load(prefix, id, restore, fallback?.id === id ? fallback : undefined, signal)
        } };
      },
      getTranscript: (id, cacheKey) => this.run(async () => {
        const stored = (await this.read(prefix))[id];
        if (!stored || !visible(stored) || stored.transcriptKey !== cacheKey) {
          return undefined;
        }
        try {
          const filename = this.transcriptPath(prefix, id);
          const stat = await fs.lstat(filename);
          if (!stat.isFile() || stat.size > MAX_VIDEO_TRANSCRIPT_FILE_BYTES) {
            throw new Error('Cached video transcript exceeds the size limit.');
          }
          const value: unknown = JSON.parse(await fs.readFile(filename, 'utf8'));
          if (!isRecord(value) || value.version !== 1 || value.cacheKey !== cacheKey || !validVideoTranscript(value.transcript)) {
            throw new Error('Invalid cached video transcript.');
          }
          return value.transcript;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
          }
          throw error;
        }
      }),
      saveTranscript: (id, cacheKey, transcript) => this.run(async () => {
        if (!/^[a-f0-9]{64}$/.test(cacheKey) || !validVideoTranscript(transcript)) {
          throw new Error('Invalid video transcript or cache version.');
        }
        const encoded = JSON.stringify({ version: 1, cacheKey, transcript });
        const size = Buffer.byteLength(encoded);
        if (size > MAX_VIDEO_TRANSCRIPT_FILE_BYTES) {
          throw new Error('Cached video transcript exceeds the size limit.');
        }
        const videos = await this.read(prefix);
        if (videos[id]) {
          await this.atomicWrite(this.transcriptPath(prefix, id), encoded);
          Object.assign(videos[id], { transcriptKey: cacheKey, transcriptBytes: size, durationSeconds: transcript.durationSeconds });
          await this.write(prefix, videos);
        }
      }),
      recordDuration: (id, durationSeconds, visualBounds) => this.run(async () => {
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
          throw new Error('Invalid cached video duration.');
        }
        if (visualBounds && !validVisualBounds(durationSeconds, visualBounds.visualStartSeconds, visualBounds.visualEndSeconds)) {
          throw new Error('Invalid cached video visual bounds.');
        }
        const videos = await this.read(prefix);
        if (videos[id]) {
          videos[id].durationSeconds = durationSeconds;
          if (visualBounds) {
            videos[id].visualStartSeconds = visualBounds.visualStartSeconds;
            videos[id].visualEndSeconds = visualBounds.visualEndSeconds;
          }
          await this.write(prefix, videos);
        }
      })
    };
  }

  private async load(prefix: string, id: string, restore?: RestoreVideo, fallback?: IncomingVideo, signal?: AbortSignal): Promise<VideoLoadResult> {
    signal?.throwIfAborted();
    const cached = await this.run(async () => {
      const stored = (await this.read(prefix))[id];
      if (!stored) {
        return undefined;
      }
      let video: VideoFile | undefined;
      if (stored.byteLength !== undefined) {
        try {
          const filename = this.contentPath(prefix, id);
          const stat = await fs.lstat(filename);
          if (!stat.isFile() || stat.size < 1 || stat.size > MAX_MEDIA_BYTES || stat.size !== stored.byteLength) {
            throw new MediaUnavailableError('Cached video file is invalid or oversized.');
          }
          video = { data: await fs.readFile(filename) };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
          }
        }
      }
      return { stored, video };
    });
    signal?.throwIfAborted();
    if (!cached) {
      return { status: 'unavailable' };
    }
    if (cached.video) {
      return { status: 'ready', video: cached.video };
    }
    const loader = fallback ?? (cached.stored.source ? restore?.(cached.stored.source) : undefined);
    if (!loader || loader.id !== id) {
      return { status: 'unavailable', reason: 'Video playback is not cached and its source is unavailable.' };
    }
    const result = await loader.load(signal);
    signal?.throwIfAborted();
    if (result.status === 'ready') {
      try {
        await this.save(prefix, id, result.video);
      } catch (error) {
        if (error instanceof MediaUnavailableError) {
          throw error;
        }
        console.warn(`[videos] unable to cache playback for ${id}:`, error);
      }
    }
    return result;
  }

  private save(prefix: string, id: string, video: VideoFile): Promise<void> {
    return this.run(async () => {
      if (!video.data.byteLength || video.data.byteLength > MAX_MEDIA_BYTES) {
        throw new MediaUnavailableError(`Video must be nonempty and no larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MiB.`);
      }
      const videos = await this.read(prefix);
      if (!videos[id]) {
        return;
      }
      await this.atomicWrite(this.contentPath(prefix, id), video.data);
      videos[id].byteLength = video.data.byteLength;
      await this.write(prefix, videos);
    });
  }

  private contentPath(prefix: string, id: string): string {
    return path.join(this.directory, `${prefix}.video-${createHash('sha256').update(id).digest('hex')}.mp4`);
  }

  private transcriptPath(prefix: string, id: string): string {
    return this.contentPath(prefix, id).replace(/\.mp4$/, '.transcript.json');
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(operation);
    this.operations = task.then(() => {}, () => {});
    return task;
  }

  private async read(prefix: string): Promise<Record<string, StoredVideo>> {
    const videos: Record<string, StoredVideo> = Object.create(null);
    const filename = path.join(this.directory, `${prefix}.videos.json`);
    try {
      const stat = await fs.stat(filename);
      if (stat.size > MAX_VIDEO_CACHE_FILE_BYTES) {
        throw new Error('Video reference manifest exceeds the size limit.');
      }
      const value: unknown = JSON.parse(await fs.readFile(filename, 'utf8'));
      if (!isRecord(value) || (value.version !== 1 && value.version !== 2) || !isRecord(value.videos)) {
        throw new Error('Expected a version 1 or 2 video manifest.');
      }
      const now = Date.now();
      for (const [id, entry] of Object.entries(value.videos)) {
        if (!isRecord(entry) || entry.id !== id || !validId(id) || !validId(entry.messageId) ||
          !isString(entry.senderId) || (entry.senderName !== undefined && !isString(entry.senderName)) ||
          !isString(entry.timestamp) || !Number.isFinite(Date.parse(entry.timestamp)) ||
          (entry.source !== undefined && !validSource(entry.source)) ||
          (entry.byteLength !== undefined && (!Number.isSafeInteger(entry.byteLength) || Number(entry.byteLength) < 1 || Number(entry.byteLength) > MAX_MEDIA_BYTES)) ||
          (entry.transcriptKey !== undefined && (typeof entry.transcriptKey !== 'string' || !/^[a-f0-9]{64}$/.test(entry.transcriptKey) ||
            !Number.isSafeInteger(entry.transcriptBytes) || Number(entry.transcriptBytes) < 1 || Number(entry.transcriptBytes) > MAX_VIDEO_TRANSCRIPT_FILE_BYTES)) ||
          (entry.transcriptKey === undefined && entry.transcriptBytes !== undefined) ||
          (entry.durationSeconds !== undefined && (typeof entry.durationSeconds !== 'number' || !Number.isFinite(entry.durationSeconds) ||
            entry.durationSeconds <= 0 || entry.durationSeconds > MAX_VIDEO_DURATION_SECONDS)) ||
          (value.version === 2 && (entry.visualStartSeconds !== undefined || entry.visualEndSeconds !== undefined) &&
            !validVisualBounds(entry.durationSeconds as number | undefined, entry.visualStartSeconds, entry.visualEndSeconds))) {
          throw new Error('Invalid cached video reference.');
        }
        const timestamp = Date.parse(entry.timestamp);
        if (timestamp <= now && timestamp + MEMORY_RETENTION_MS > now) {
          const video = entry as unknown as StoredVideo;
          videos[id] = { ...reference(video), source: video.source, byteLength: video.byteLength,
            transcriptKey: video.transcriptKey, transcriptBytes: video.transcriptBytes,
            expiresAt: new Date(timestamp + MEMORY_RETENTION_MS).toISOString() };
          // Version 1 could store a visual-track duration as the full clip duration.
          if (value.version === 1) {
            delete videos[id].durationSeconds;
            delete videos[id].visualStartSeconds;
            delete videos[id].visualEndSeconds;
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    return videos;
  }

  private async write(prefix: string, videos: Record<string, StoredVideo>): Promise<void> {
    const entries = Object.values(videos).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const encode = (): string => JSON.stringify({ version: 2, videos: Object.fromEntries(entries.map((video) => [video.id, video])) });
    let bytes = entries.reduce((sum, video) => sum + (video.byteLength ?? 0) + (video.transcriptBytes ?? 0), 0);
    let encoded = encode();
    while (entries.length > MAX_CACHED_VIDEOS_PER_CONVERSATION || bytes > MAX_VIDEO_CACHE_BYTES || Buffer.byteLength(encoded) > MAX_VIDEO_CACHE_FILE_BYTES) {
      const oldest = entries.shift();
      bytes -= (oldest?.byteLength ?? 0) + (oldest?.transcriptBytes ?? 0);
      encoded = encode();
    }
    const manifest = path.join(this.directory, `${prefix}.videos.json`);
    if (entries.length === 0) {
      await fs.rm(manifest, { force: true });
    } else {
      await this.atomicWrite(manifest, encoded);
    }
    const keep = new Set(entries.filter((video) => video.byteLength !== undefined).map((video) => path.basename(this.contentPath(prefix, video.id))));
    for (const video of entries.filter((video) => video.transcriptKey !== undefined)) {
      keep.add(path.basename(this.transcriptPath(prefix, video.id)));
    }
    for (const file of await fs.readdir(this.directory)) {
      if (file.startsWith(`${prefix}.video-`) && /^[a-f0-9]{64}\.video-[a-f0-9]{64}\.(?:mp4|transcript\.json)$/.test(file) && !keep.has(file)) {
        await fs.rm(path.join(this.directory, file), { force: true });
      }
    }
  }

  private async atomicWrite(filename: string, content: string | Uint8Array): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, filename);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  private cleanup(): Promise<void> {
    return this.run(async () => {
      const prefixes = new Set((await fs.readdir(this.directory)).flatMap((filename) => {
        const match = /^([a-f0-9]{64})\.(?:videos\.json|video-[a-f0-9]{64}\.(?:mp4|transcript\.json))$/.exec(filename);
        return match ? [match[1]] : [];
      }));
      for (const prefix of prefixes) {
        try {
          await this.write(prefix, await this.read(prefix));
        } catch (error) {
          console.warn(`[videos] unable to prune ${prefix}:`, error);
        }
      }
    });
  }
}
