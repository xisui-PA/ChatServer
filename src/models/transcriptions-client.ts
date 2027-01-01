import { MAX_MEDIA_BYTES, MAX_TRANSCRIPT_CHARS } from '../limit';
import { AudioFile } from '../messagers/interface';
import type { ModelEndpoint } from './model-http';
import { ResponsesApiError, resolveModelTimeoutMs } from './responses-client';
import { isRecord, isString } from '../type-guards';

/** A provider-bound speech-to-text model, independent of text-generation capabilities. */
export interface TranscriptionModel {
  transcribe(audio: AudioFile, signal?: AbortSignal): Promise<string>;
  transcribeDetailed?(audio: AudioFile, signal?: AbortSignal): Promise<TranscriptionResult>;
}

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscriptionResult {
  text: string;
  segments?: readonly TranscriptionSegment[];
}

interface TranscriptionRequest extends ModelEndpoint {
  audio: AudioFile;
  signal?: AbortSignal;
}

/** Calls an OpenAI-compatible audio/transcriptions endpoint using native multipart upload. */
export async function createTranscription(request: TranscriptionRequest): Promise<string> {
  return (await createTranscriptionResult(request, false)).text;
}

/** Preserves segment timestamps when returned by a compatible JSON endpoint. */
export async function createTranscriptionResult(request: TranscriptionRequest, preserveSegments = true): Promise<TranscriptionResult> {
  request.signal?.throwIfAborted();
  if (request.audio.data.byteLength === 0 || request.audio.data.byteLength > MAX_MEDIA_BYTES) {
    throw new Error(`Transcription audio must be nonempty and no larger than ${MAX_MEDIA_BYTES / (1024 * 1024)} MiB.`);
  }
  const url = `${request.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  const timeoutMs = resolveModelTimeoutMs(request.timeoutMs);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  request.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const form = new FormData();
    form.set('model', request.model);
    form.set('response_format', 'json');
    form.set('file', new Blob([new Uint8Array(request.audio.data)], { type: request.audio.mimeType }), request.audio.filename);
    const response = await fetch(url, {
      dispatcher: request.dispatcher,
      method: 'POST',
      headers: { Authorization: `Bearer ${request.apiKey}` },
      body: form,
      signal: controller.signal,
      redirect: 'error'
    });
    if (!response.ok) {
      throw new ResponsesApiError(`Transcription request to ${url} failed with HTTP ${response.status}.`, response.status);
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch (error) {
      if (controller.signal.aborted) {
        throw error;
      }
      throw new ResponsesApiError('Transcription model returned invalid JSON.', response.status);
    }
    if (!isRecord(result) ||
      !('text' in result) || !isString(result.text) || result.text.length > MAX_TRANSCRIPT_CHARS) {
      throw new ResponsesApiError(`Transcription model must return a text string of at most ${MAX_TRANSCRIPT_CHARS} characters.`, response.status);
    }
    let segments: TranscriptionSegment[] | undefined;
    if (preserveSegments && result.segments !== undefined) {
      if (!Array.isArray(result.segments) || result.segments.length > 1000) {
        throw new ResponsesApiError('Transcription model returned invalid timing segments.');
      }
      segments = result.segments.map((segment: unknown) => {
        if (!isRecord(segment) || typeof segment.start !== 'number' || !Number.isFinite(segment.start) || segment.start < 0 ||
          typeof segment.end !== 'number' || !Number.isFinite(segment.end) || segment.end < segment.start ||
          !isString(segment.text) || segment.text.length > MAX_TRANSCRIPT_CHARS) {
          throw new ResponsesApiError('Transcription model returned invalid timing segments.');
        }
        return { start: segment.start, end: segment.end, text: segment.text.trim() };
      });
      if (segments.reduce((sum, segment) => sum + segment.text.length, 0) > MAX_TRANSCRIPT_CHARS) {
        throw new ResponsesApiError('Transcription timing segments exceed the text limit.');
      }
    }
    return { text: result.text.trim(), segments };
  } catch (error) {
    request.signal?.throwIfAborted();
    if (controller.signal.aborted) {
      throw new ResponsesApiError(`Transcription request to ${url} timed out after ${timeoutMs} ms.`);
    }
    if (error instanceof ResponsesApiError) {
      throw error;
    }
    throw new ResponsesApiError(`Transcription request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
  }
}
