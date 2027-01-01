import { MAX_MUSIC_DURATION_SECONDS, MAX_TOOL_ARGUMENT_CHARS } from '../limit';
import type { AudioFile } from '../messagers/interface';
import { convertAudio } from './audio-conversion';
import type { ModelEndpoint } from './model-http';
import { ResponsesApiError, resolveModelTimeoutMs } from './responses-client';
import { readAudioResponse } from './speech-client';
import { parseWav } from './voice-synthesizer';

export interface MusicInput {
  prompt: string;
  lyrics?: string;
  durationSeconds?: number;
  vocalLanguage?: string;
  seed?: number;
  audioConversionCmd?: string;
}

export interface MusicModel {
  generateMusic(input: MusicInput, signal?: AbortSignal): Promise<AudioFile>;
}

export function musicDurationSeconds(value: unknown): number {
  if (value === undefined || value === null) {
    return MAX_MUSIC_DURATION_SECONDS;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > MAX_MUSIC_DURATION_SECONDS) {
    throw new Error(`Music duration must be a whole number of seconds from 10 to ${MAX_MUSIC_DURATION_SECONDS}.`);
  }
  return value;
}

function validateMusic(audio: AudioFile, source: string): void {
  const { samples, frameBytes, sampleRate } = parseWav(audio, source);
  if (samples.length / frameBytes > sampleRate * MAX_MUSIC_DURATION_SECONDS) {
    throw new Error(`${source} returned music longer than ${MAX_MUSIC_DURATION_SECONDS} seconds.`);
  }
}

/** Submit one non-streaming mlx-serve music request. Never retry ambiguous submissions. */
export async function createMusic(request: MusicInput & ModelEndpoint & { signal?: AbortSignal }): Promise<AudioFile> {
  request.signal?.throwIfAborted();
  if (!request.prompt.trim() || request.prompt.length > MAX_TOOL_ARGUMENT_CHARS) {
    throw new Error(`Music prompt must contain 1–${MAX_TOOL_ARGUMENT_CHARS} characters.`);
  }
  if (request.seed !== undefined && (!Number.isSafeInteger(request.seed) || request.seed < 0)) {
    throw new Error('Music seed must be a nonnegative safe integer.');
  }
  if (request.audioConversionCmd !== undefined &&
    (!request.audioConversionCmd.includes('{input}') || !request.audioConversionCmd.includes('{output}'))) {
    throw new Error('audioConversionCmd must contain {input} and {output}.');
  }
  const durationSeconds = musicDurationSeconds(request.durationSeconds);
  const timeoutMs = resolveModelTimeoutMs(request.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  let audio: AudioFile;
  try {
    const response = await fetch(`${request.baseUrl.replace(/\/+$/, '')}/audio/music-generations`, {
      method: 'POST', dispatcher: request.dispatcher, redirect: 'error', signal,
      headers: { Authorization: `Bearer ${request.apiKey}`, 'Content-Type': 'application/json', Accept: 'audio/wav' },
      body: JSON.stringify({
        model: request.model, prompt: request.prompt, lyrics: request.lyrics,
        duration_seconds: durationSeconds, vocal_language: request.vocalLanguage, seed: request.seed
      })
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ResponsesApiError(`Music request failed with HTTP ${response.status}.`, response.status);
    }
    audio = await readAudioResponse(response, 'Music');
    validateMusic(audio, 'mlx-serve');
    signal.throwIfAborted();
  } catch (error) {
    request.signal?.throwIfAborted();
    if (deadline.aborted) {
      throw new ResponsesApiError(`Music request timed out after ${timeoutMs} ms.`);
    }
    throw error;
  }
  if (request.audioConversionCmd) {
    audio = await convertAudio(audio, request.audioConversionCmd, request.signal);
    validateMusic(audio, 'audioConversionCmd');
  }
  request.signal?.throwIfAborted();
  return audio;
}
