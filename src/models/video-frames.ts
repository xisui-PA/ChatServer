import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUDIO_CLEANUP_RETRIES, AUDIO_CLEANUP_RETRY_DELAY_MS, AUDIO_CONVERSION_STDERR_CHARS,
  MAX_CACHED_IMAGES_PER_CONVERSATION, MAX_IMAGE_BYTES, MAX_MEDIA_ATTEMPTS, MAX_MEDIA_BYTES, MAX_VIDEO_DURATION_SECONDS, MAX_VIDEO_FRAME_BYTES,
  MAX_VIDEO_FRAME_DIMENSION, MAX_VIDEO_FRAMES_PER_MINUTE, MAX_VIDEO_PIXELS, VIDEO_PROCESSING_TIMEOUT_MS
} from '../limit';
import { IncomingVideo, VideoFile } from '../messagers/interface';
import { imageDataUrl } from '../messagers/images';
import { MediaUnavailableError } from '../messagers/media';
import { isRecord } from '../type-guards';
import { PendingMediaError } from './pending-media';

export interface VideoFrame {
  id: string;
  videoId: string;
  videoTimestampSeconds: number;
  dataUrl: string;
}

export interface VideoVisualBounds {
  visualStartSeconds: number;
  visualEndSeconds: number;
}

export interface VideoFrames extends VideoVisualBounds {
  /** Full container duration, including audio beyond the visual track. */
  durationSeconds: number;
  frames: readonly VideoFrame[];
  samplingTruncated?: boolean;
}

export interface VideoFrameOptions {
  maxVideoFramesPerMinute?: number;
  maxFrames?: number;
}

interface VideoState {
  result?: VideoFrames | null;
  loading?: Promise<VideoFrames | undefined>;
}

interface VideoSourceState {
  attempts: number;
  unavailable: boolean;
  selections: Map<string, VideoState>;
}

const states = new WeakMap<object, VideoSourceState>();

export function validateVideoFrameRate(rate: number): number {
  if (!Number.isSafeInteger(rate) || rate < 1) {
    throw new Error('maxVideoFramesPerMinute must be a positive integer within the safe integer range.');
  }
  return rate;
}

/** Stable for both a sampled frame and an explicit request at the same timestamp. */
export function videoFrameId(videoId: string, timestampSeconds: number): string {
  return `${videoId}:frame@${timestampSeconds}`;
}

export function validateVideoTimestamp(timestampSeconds: number, durationSeconds?: number): void {
  if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0 ||
    timestampSeconds >= (durationSeconds ?? MAX_VIDEO_DURATION_SECONDS)) {
    throw new Error(`timestampSeconds must be finite, nonnegative, and less than ${durationSeconds ?? MAX_VIDEO_DURATION_SECONDS} seconds.`);
  }
}

/** Samples across the entire duration, including a frame for every nonempty short clip. */
export function videoFrameTimestamps(durationSeconds: number, rate = MAX_VIDEO_FRAMES_PER_MINUTE, maxFrames = Infinity): number[] {
  validateVideoFrameRate(rate);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
    throw new MediaUnavailableError(`Video duration must be positive and at most ${MAX_VIDEO_DURATION_SECONDS} seconds.`);
  }
  if (maxFrames !== Infinity && (!Number.isSafeInteger(maxFrames) || maxFrames < 0)) {
    throw new Error('Video frame budget must be a nonnegative safe integer.');
  }
  const requested = Math.max(1, Math.ceil(durationSeconds * rate / 60));
  const count = Math.min(requested, maxFrames);
  if (!Number.isSafeInteger(count)) {
    throw new Error('A finite frame budget is required for this sampling rate.');
  }
  return Array.from({ length: count }, (_, index) => {
    const position = count === requested ? index : count <= 1 ? 0 : Math.floor(index * requested / count);
    return Math.min(durationSeconds - Number.EPSILON * durationSeconds, position * 60 / rate);
  });
}

/** Executes FFmpeg directly with bounded output; cancellation waits for process exit before cleanup. */
export async function mediaCommand(
  executable: string, args: string[], directory: string, maxBytes: number, signal: AbortSignal
): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let failure: Error | undefined;
    const abort = (): void => {
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) {
        failure = new MediaUnavailableError('Converted media exceeds the size limit.');
        child.kill('SIGKILL');
      } else {
        chunks.push(chunk);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(0, AUDIO_CONVERSION_STDERR_CHARS);
    });
    child.on('error', () => {
      failure = new Error(`Unable to start ${executable}. Install FFmpeg and ffprobe on PATH.`);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) {
        reject(signal.reason);
      } else if (failure) {
        reject(failure);
      } else if (code !== 0) {
        reject(new MediaUnavailableError(`${executable} failed (exit ${code ?? 'unknown'}): ${stderr.trim()}`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    if (signal.aborted) {
      abort();
    }
  });
}

/** Uses a fixed local filename and argument arrays; neither message text nor paths become shell commands. */
export async function extractVideoFrames(video: VideoFile, videoId: string, signal?: AbortSignal, timestampSeconds?: number, options: VideoFrameOptions = {}): Promise<VideoFrames> {
  signal?.throwIfAborted();
  if (timestampSeconds !== undefined) {
    validateVideoTimestamp(timestampSeconds);
  }
  if (video.data.byteLength === 0 || video.data.byteLength > MAX_MEDIA_BYTES) {
    throw new MediaUnavailableError(`Video must be nonempty and no larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MiB.`);
  }
  const deadline = AbortSignal.timeout(VIDEO_PROCESSING_TIMEOUT_MS);
  const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-'));
  try {
    await fs.writeFile(path.join(directory, 'input.mp4'), video.data, { mode: 0o600 });
    const probe = await mediaCommand('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,start_time,duration:format=duration', '-of', 'json', 'input.mp4'
    ], directory, AUDIO_CONVERSION_STDERR_CHARS, operation);
    let info: unknown;
    try {
      info = JSON.parse(probe.toString('utf8')) as unknown;
    } catch {
      throw new MediaUnavailableError('Unable to read video metadata.');
    }
    const stream = isRecord(info) && Array.isArray(info.streams) ? info.streams[0] as unknown : undefined;
    if (!isRecord(stream) || !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) ||
      Number(stream.width) <= 0 || Number(stream.height) <= 0 || Number(stream.width) * Number(stream.height) > MAX_VIDEO_PIXELS) {
      throw new MediaUnavailableError('Video has no supported video stream or exceeds the decoded pixel limit.');
    }
    const format = isRecord(info) && isRecord(info.format) ? info.format : {};
    const durationSeconds = Number(format.duration ?? stream.duration);
    // Validate duration even for an explicit single-frame request.
    const rate = options.maxVideoFramesPerMinute ?? MAX_VIDEO_FRAMES_PER_MINUTE;
    videoFrameTimestamps(durationSeconds, rate, 0);
    const start = Number(stream.start_time ?? 0);
    const visualStartSeconds = Number.isFinite(start) ? Math.max(0, start) : 0;
    const visualDuration = Number(stream.duration);
    const visualEndSeconds = Number.isFinite(visualDuration) && visualDuration > 0
      ? Math.min(durationSeconds, visualStartSeconds + visualDuration) : durationSeconds;
    const sampled = videoFrameTimestamps(visualEndSeconds - visualStartSeconds, rate, options.maxFrames)
      .map((timestamp) => timestamp + visualStartSeconds);
    if (timestampSeconds !== undefined) {
      validateVideoTimestamp(timestampSeconds, durationSeconds);
    }
    const timestamps = timestampSeconds === undefined ? sampled :
      timestampSeconds >= visualStartSeconds && timestampSeconds < visualEndSeconds ? [timestampSeconds] : [];
    const frames: VideoFrame[] = [];
    let bytes = 0;
    for (const timestamp of timestamps) {
      const image = await mediaCommand('ffmpeg', [
        '-nostdin', '-v', 'error', '-threads', '1', '-protocol_whitelist', 'file,pipe',
        '-ss', timestamp.toFixed(6), '-f', 'mov', '-i', 'input.mp4', '-map', '0:v:0', '-an', '-sn',
        '-vf', `scale=${MAX_VIDEO_FRAME_DIMENSION}:${MAX_VIDEO_FRAME_DIMENSION}:force_original_aspect_ratio=decrease`,
        '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1'
      ], directory, Math.min(MAX_IMAGE_BYTES, MAX_VIDEO_FRAME_BYTES - bytes), operation);
      bytes += image.byteLength;
      let dataUrl: string;
      try {
        dataUrl = imageDataUrl(image.toString('base64'));
      } catch {
        throw new MediaUnavailableError('Video decoder did not produce a valid image frame.');
      }
      frames.push({
        id: videoFrameId(videoId, timestamp), videoId, videoTimestampSeconds: timestamp,
        dataUrl
      });
    }
    return { durationSeconds, visualStartSeconds, visualEndSeconds, frames,
      samplingTruncated: timestampSeconds === undefined && frames.length < Math.ceil((visualEndSeconds - visualStartSeconds) * rate / 60) };
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: AUDIO_CLEANUP_RETRIES, retryDelay: AUDIO_CLEANUP_RETRY_DELAY_MS });
  }
}

/** Reuses extraction across snapshots and model variants; a pending source remains retryable. */
export async function loadVideoFrames(video: IncomingVideo, signal?: AbortSignal, timestampSeconds?: number, options: VideoFrameOptions = {}): Promise<VideoFrames | undefined> {
  signal?.throwIfAborted();
  if (timestampSeconds !== undefined) {
    validateVideoTimestamp(timestampSeconds);
  }
  const identity = video.retryIdentity ?? video;
  let source = states.get(identity);
  if (!source) {
    source = { attempts: 0, unavailable: false, selections: new Map() };
    states.set(identity, source);
  }
  if (source.unavailable) {
    return undefined;
  }
  const selections = source.selections;
  const key = JSON.stringify([timestampSeconds ?? null, options.maxVideoFramesPerMinute ?? MAX_VIDEO_FRAMES_PER_MINUTE, options.maxFrames ?? null]);
  let state = selections.get(key);
  if (!state) {
    state = {};
    if (selections.size >= MAX_CACHED_IMAGES_PER_CONVERSATION) {
      const oldest = selections.keys().next().value;
      if (oldest !== undefined) {
        selections.delete(oldest);
      }
    }
    selections.set(key, state);
  }
  if (state.result !== undefined) {
    return state.result ?? undefined;
  }
  if (state.loading) {
    return state.loading;
  }
  const current = state;
  current.loading = (async () => {
    let loaded;
    try {
      loaded = await video.load(signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MediaUnavailableError) {
        source.unavailable = true;
        current.result = null;
        return undefined;
      }
      if (++source.attempts < MAX_MEDIA_ATTEMPTS) {
        throw new PendingMediaError(`Video ${video.id} download failed; waiting for a later turn.`);
      }
      current.result = null;
      source.unavailable = true;
      return undefined;
    }
    signal?.throwIfAborted();
    if (loaded.status === 'pending') {
      if (++source.attempts < MAX_MEDIA_ATTEMPTS) {
        throw new PendingMediaError(`Video ${video.id} is pending; waiting for a later turn.`);
      }
      current.result = null;
      source.unavailable = true;
      return undefined;
    }
    if (loaded.status === 'unavailable') {
      source.unavailable = true;
      current.result = null;
      return undefined;
    }
    try {
      source.attempts = 0;
      current.result = await extractVideoFrames(loaded.video, video.id, signal, timestampSeconds, options);
      return current.result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof MediaUnavailableError)) {
        throw error;
      }
      console.warn(`[video] ${video.id} unavailable: ${error.message}`);
      current.result = null;
      return undefined;
    }
  })();
  try {
    return await current.loading;
  } finally {
    current.loading = undefined;
  }
}
