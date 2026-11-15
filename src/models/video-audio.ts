import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUDIO_CLEANUP_RETRIES, AUDIO_CLEANUP_RETRY_DELAY_MS, AUDIO_CONVERSION_STDERR_CHARS,
  MAX_MEDIA_BYTES, MAX_VIDEO_DURATION_SECONDS, VIDEO_AUDIO_CHUNK_SECONDS, VIDEO_PROCESSING_TIMEOUT_MS
} from '../limit';
import { AudioFile, VideoFile } from '../messagers/interface';
import { MediaUnavailableError } from '../messagers/media';
import { isRecord } from '../type-guards';
import { mediaCommand } from './video-frames';

export interface VideoAudioChunk {
  durationSeconds: number;
  startSeconds: number;
  endSeconds: number;
  /** Missing when the video has no audio stream. */
  audio?: AudioFile;
  emptyAudio?: boolean;
}

/** Extracts one bounded mono WAV at a time; model latency does not consume the decoder deadline. */
export async function* extractVideoAudio(video: VideoFile, signal?: AbortSignal): AsyncGenerator<VideoAudioChunk> {
  signal?.throwIfAborted();
  if (!video.data.byteLength || video.data.byteLength > MAX_MEDIA_BYTES) {
    throw new MediaUnavailableError(`Video must be nonempty and no larger than ${MAX_MEDIA_BYTES / 1024 / 1024} MiB.`);
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chatserver-video-audio-'));
  let conversionMs = 0;
  const run = async (executable: string, args: string[], maxBytes: number): Promise<Buffer> => {
    const remaining = VIDEO_PROCESSING_TIMEOUT_MS - conversionMs;
    if (remaining <= 0) {
      throw new Error('Video audio conversion timed out.');
    }
    const deadline = AbortSignal.timeout(Math.ceil(remaining));
    const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const started = performance.now();
    try {
      return await mediaCommand(executable, args, directory, maxBytes, operation);
    } finally {
      conversionMs += performance.now() - started;
    }
  };
  try {
    await fs.writeFile(path.join(directory, 'input.mp4'), video.data, { mode: 0o600 });
    const probe = await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', 'mov',
      '-select_streams', 'a:0', '-show_entries', 'stream=duration,start_time:format=duration', '-of', 'json', 'input.mp4'],
    AUDIO_CONVERSION_STDERR_CHARS);
    const info: unknown = JSON.parse(probe.toString('utf8'));
    const stream = isRecord(info) && Array.isArray(info.streams) ? info.streams[0] as unknown : undefined;
    const format = isRecord(info) && isRecord(info.format) ? info.format : {};
    const durationSeconds = Number(format.duration ?? (isRecord(stream) ? stream.duration : undefined));
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MAX_VIDEO_DURATION_SECONDS) {
      throw new MediaUnavailableError('Video has an invalid or unsupported duration.');
    }
    if (!isRecord(stream)) {
      yield { durationSeconds, startSeconds: 0, endSeconds: durationSeconds };
      return;
    }
    const streamStart = Number(stream.start_time ?? 0);
    const streamDuration = Number(stream.duration);
    const trackStart = Number.isFinite(streamStart) ? streamStart : 0;
    const audioStart = Math.max(0, trackStart);
    const audioEnd = Number.isFinite(streamDuration) && streamDuration >= 0 ? Math.min(durationSeconds, trackStart + streamDuration) : durationSeconds;
    let yielded = false;
    for (let startSeconds = audioStart; startSeconds < audioEnd; startSeconds += VIDEO_AUDIO_CHUNK_SECONDS) {
      const endSeconds = Math.min(audioEnd, startSeconds + VIDEO_AUDIO_CHUNK_SECONDS);
      const data = await run('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '1', '-protocol_whitelist', 'file,pipe',
        '-ss', String(startSeconds), '-f', 'mov', '-i', 'input.mp4', '-t', String(endSeconds - startSeconds),
        '-map', '0:a:0', '-vn', '-sn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'], MAX_MEDIA_BYTES);
      if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') {
        throw new MediaUnavailableError('Video audio decoder did not produce WAV data.');
      }
      if (!wavHasSamples(data)) {
        break;
      }
      yielded = true;
      yield { durationSeconds, startSeconds, endSeconds, audio: { data, mimeType: 'audio/wav', filename: `audio-${startSeconds}.wav` } };
    }
    if (!yielded) {
      // An advertised but empty audio track is silence, rather than an STT failure.
      yield { durationSeconds, startSeconds: audioStart, endSeconds: audioStart, emptyAudio: true };
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: AUDIO_CLEANUP_RETRIES, retryDelay: AUDIO_CLEANUP_RETRY_DELAY_MS });
  }
}

/** Streaming WAV headers may advertise an unknown data size even when EOF contains no samples. */
function wavHasSamples(data: Buffer): boolean {
  for (let offset = 12; offset + 8 <= data.length;) {
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (data.toString('ascii', offset, offset + 4) === 'data') {
      return Math.min(size, data.length - start) >= 2;
    }
    if (size > data.length - start) {
      throw new MediaUnavailableError('Video decoder returned a malformed WAV chunk.');
    }
    offset = start + size + size % 2;
  }
  throw new MediaUnavailableError('Video decoder returned WAV without a data chunk.');
}
