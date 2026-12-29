import { CachedImage } from '../conversations/image-store';
import { MAX_VIDEO_FRAMES_PER_MINUTE, MEMORY_RETENTION_MS } from '../limit';
import { ConversationMessage, IncomingMessage, IncomingVideo, snapshotSources, VideoLoadResult } from '../messagers/interface';
import { loadVideoFrames, validateVideoFrameRate, validateVideoTimestamp, VideoFrameOptions, videoFrameId, videoFrameTimestamps, VideoVisualBounds } from './video-frames';
import { videoFrameCost, videoTokenBudget } from './video-budget';
import type { VideoTranscript } from './video-transcript';

export interface ConversationVideoFrames extends VideoVisualBounds {
  durationSeconds: number;
  frames: readonly CachedImage[];
  samplingTruncated?: boolean;
}

interface VideoInputSource extends Partial<VideoVisualBounds> {
  source: ConversationMessage;
  durationSeconds?: number;
}

interface VideoTurn {
  sources: Map<string, Promise<VideoInputSource | undefined>>;
  transcripts: Map<string, Promise<VideoTranscript>>;
}

const turns = new WeakMap<IncomingMessage, VideoTurn>();
const selections = new WeakMap<IncomingMessage, Map<string, Promise<ConversationVideoFrames | undefined>>>();

export function videoTurn(message: IncomingMessage): VideoTurn {
  let turn = turns.get(message);
  if (!turn) {
    turn = { sources: new Map(), transcripts: new Map() };
    turns.set(message, turn);
  }
  return turn;
}

/** Frame selections stay separate so newly granted image access can persist frames for edits. */
export function shareVideoTurn(message: IncomingMessage, reply: IncomingMessage): void {
  turns.set(reply, videoTurn(message));
}

export async function resolveVideoSource(message: IncomingMessage, videoId: string): Promise<VideoInputSource | undefined> {
  const resolved = videoTurn(message).sources;
  let source = resolved.get(videoId);
  if (!source) {
    source = (async () => {
      const current = snapshotSources(message).find((source) => source.video?.id === videoId);
      if (!message.videoAccess) {
        return current?.video ? { source: { ...current, video: sharedVideo(current.video) } } : undefined;
      }
      try {
        if (current) {
          await message.videoAccess.remember(current);
        }
        const stored = await message.videoAccess.get(videoId, current?.video);
        return stored ? { durationSeconds: stored.durationSeconds,
          visualStartSeconds: stored.visualStartSeconds, visualEndSeconds: stored.visualEndSeconds, source: {
            id: stored.messageId, text: '[Video]', senderId: stored.senderId, senderName: stored.senderName,
            timestamp: stored.timestamp, video: sharedVideo(stored.video, current?.video)
          } } : undefined;
      } catch (error) {
        if (!current) {
          throw error;
        }
        console.warn(`[video] unable to retain ${videoId}:`, error);
        return { source: { ...current, video: current.video ? sharedVideo(current.video) : undefined } };
      }
    })();
    resolved.set(videoId, source);
    source.catch(() => resolved.delete(videoId));
  }
  return source;
}

/** Frame and transcript processing share one successful playback load in the current turn. */
function sharedVideo(video: IncomingVideo, original = video): IncomingVideo {
  let pending: Promise<VideoLoadResult> | undefined;
  return { ...video, retryIdentity: original.retryIdentity ?? original, load: async (signal) => {
    signal?.throwIfAborted();
    pending ??= video.load(signal);
    try {
      const result = await pending;
      if (result.status !== 'ready') {
        pending = undefined;
      }
      return result;
    } catch (error) {
      pending = undefined;
      throw error;
    }
  } };
}

/** Resolves only a video in this conversation; sampled frames share the existing image cache. */
export async function readConversationVideo(
  message: IncomingMessage, videoId: string, signal?: AbortSignal, timestampSeconds?: number, options: VideoFrameOptions = {}
): Promise<ConversationVideoFrames | undefined> {
  signal?.throwIfAborted();
  if (timestampSeconds !== undefined) {
    validateVideoTimestamp(timestampSeconds);
  }
  let reads = selections.get(message);
  if (!reads) {
    reads = new Map();
    selections.set(message, reads);
  }
  const rate = validateVideoFrameRate(options.maxVideoFramesPerMinute ?? MAX_VIDEO_FRAMES_PER_MINUTE);
  const key = JSON.stringify([videoId, timestampSeconds ?? null, rate, options.maxFrames ?? null]);
  let read = reads.get(key);
  if (!read) {
    read = buildVideoInput(message, videoId, signal, timestampSeconds, { ...options, maxVideoFramesPerMinute: rate });
    reads.set(key, read);
    read.catch(() => reads?.delete(key));
  }
  return read;
}

async function buildVideoInput(
  message: IncomingMessage, videoId: string, signal?: AbortSignal, timestampSeconds?: number, options: VideoFrameOptions = {}
): Promise<ConversationVideoFrames | undefined> {
  const resolved = await resolveVideoSource(message, videoId);
  const source = resolved?.source;
  if (!source?.video || !resolved) {
    return undefined;
  }
  const rate = options.maxVideoFramesPerMinute ?? MAX_VIDEO_FRAMES_PER_MINUTE;
  const maxFrames = options.maxFrames ?? Math.floor(videoTokenBudget(message) / videoFrameCost(source, videoId, message.contextLimits));
  if (maxFrames === 0) {
    return undefined;
  }
  if (resolved.durationSeconds !== undefined) {
    if (timestampSeconds !== undefined) {
      validateVideoTimestamp(timestampSeconds, resolved.durationSeconds);
    }
  }
  if (resolved.durationSeconds !== undefined && resolved.visualStartSeconds !== undefined && resolved.visualEndSeconds !== undefined) {
    const { durationSeconds, visualStartSeconds, visualEndSeconds } = resolved;
    const visualDuration = visualEndSeconds - visualStartSeconds;
    const timestamps = timestampSeconds === undefined
      ? videoFrameTimestamps(visualDuration, rate, maxFrames).map((timestamp) => timestamp + visualStartSeconds)
      : timestampSeconds >= visualStartSeconds && timestampSeconds < visualEndSeconds ? [timestampSeconds] : [];
    const access = message.imageAccess;
    if (access) {
      const cached = await Promise.all(timestamps.map((timestamp) => access.get(videoFrameId(videoId, timestamp))));
      signal?.throwIfAborted();
      if (cached.every((frame, index) => frame?.videoId === videoId && frame.videoTimestampSeconds === timestamps[index])) {
        return { durationSeconds, visualStartSeconds, visualEndSeconds, frames: cached as CachedImage[],
          samplingTruncated: timestampSeconds === undefined && timestamps.length < Math.ceil(visualDuration * rate / 60) };
      }
    }
  }
  const result = await loadVideoFrames(source.video, signal, timestampSeconds, { maxVideoFramesPerMinute: rate, maxFrames });
  if (!result) {
    return undefined;
  }
  resolved.durationSeconds = result.durationSeconds;
  resolved.visualStartSeconds = result.visualStartSeconds;
  resolved.visualEndSeconds = result.visualEndSeconds;
  try {
    await message.videoAccess?.recordDuration(videoId, result.durationSeconds, result);
  } catch (error) {
    console.warn(`[video] unable to retain duration for ${videoId}:`, error);
  }
  const timestamp = source.timestamp ?? new Date().toISOString();
  const frames: CachedImage[] = [];
  for (const frame of result.frames) {
    signal?.throwIfAborted();
    if (message.imageAccess) {
      try {
        await message.imageAccess.save(source, { ...frame, load: async () => frame.dataUrl }, frame.dataUrl);
      } catch (error) {
        signal?.throwIfAborted();
        console.warn(`[video] unable to cache ${frame.id}:`, error);
      }
    }
    frames.push({ ...frame, ...frameSource(source, timestamp) });
  }
  return { durationSeconds: result.durationSeconds,
    visualStartSeconds: result.visualStartSeconds, visualEndSeconds: result.visualEndSeconds,
    frames, samplingTruncated: result.samplingTruncated };
}

function frameSource(source: ConversationMessage, timestamp: string): Pick<CachedImage, 'messageId' | 'senderId' | 'senderName' | 'timestamp' | 'expiresAt'> {
  return {
    messageId: source.id ?? '', senderId: source.senderId, senderName: source.senderName, timestamp,
    expiresAt: new Date(Date.parse(timestamp) + MEMORY_RETENTION_MS).toISOString()
  };
}
