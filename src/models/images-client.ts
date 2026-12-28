import { MAX_ENCODED_IMAGE_BYTES, MEDIA_RESPONSE_OVERHEAD_BYTES } from '../limit';
import { ImageFile } from '../messagers/interface';
import { isRecord, isString } from '../type-guards';
import { decodeGeneratedImage, ImageCallLog } from './image-generation';
import type { ModelEndpoint } from './model-http';
import { ResponsesApiError, resolveModelTimeoutMs } from './responses-client';

export interface ImageInput {
  log?: ImageCallLog;
  prompt: string;
  references: readonly ImageFile[];
  sizeLimit: string;
  /** Optional request preference. Always validate the actual returned bytes. */
  format?: 'png' | 'jpeg';
}

export interface ImageModel {
  generateImage(input: ImageInput, signal?: AbortSignal): Promise<ImageFile>;
}

interface ImageRequest extends ImageInput, ModelEndpoint {
  /** Requested output size. Chat uses automatic sizing within its separate validation limits. */
  size?: string;
  signal?: AbortSignal;
}

/** Limit the JSON envelope before parsing possibly large base64 output. */
async function readImageResult(response: Response): Promise<string> {
  const limit = MAX_ENCODED_IMAGE_BYTES + MEDIA_RESPONSE_OVERHEAD_BYTES;
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Image response is missing or oversized.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      total += chunk.value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error('Image response exceeds the size limit.');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  let result: unknown;
  try {
    result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Image model returned invalid JSON.');
  }
  if (!isRecord(result) || result.error || !Array.isArray(result.data) || result.data.length !== 1 ||
    !isRecord(result.data[0]) || !isString(result.data[0].b64_json)) {
    throw new Error('Image model must return a single image in data[0].b64_json.');
  }
  return result.data[0].b64_json;
}

/** One billable request. Never automatically retry an ambiguous image request. */
export async function createImage(request: ImageRequest): Promise<ImageFile> {
  request.signal?.throwIfAborted();
  if (!request.prompt.trim()) {
    throw new Error('Image prompt must be nonempty.');
  }
  const editing = request.references.length > 0;
  const endpoint = editing ? 'images/edits' : 'images/generations';
  const url = `${request.baseUrl.replace(/\/+$/, '')}/${endpoint}`;
  const fields = {
    model: request.model, prompt: request.prompt, n: 1, size: request.size ?? 'auto',
    ...(request.format === undefined ? {} : { output_format: request.format }),
    ...(request.format === 'jpeg' ? { output_compression: 90 } : {})
  };
  const headers: Record<string, string> = { Authorization: `Bearer ${request.apiKey}` };
  let body: string | FormData;
  if (editing) {
    body = new FormData();
    for (const [name, value] of Object.entries(fields)) {
      body.set(name, String(value));
    }
    for (const image of request.references) {
      const file = new Blob([new Uint8Array(image.data)], { type: image.mimeType });
      body.append(request.references.length === 1 ? 'image' : 'image[]', file, image.filename);
    }
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(fields);
  }
  const timeoutMs = resolveModelTimeoutMs(request.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  const log = request.log;
  log?.request(timeoutMs, request.sizeLimit);
  try {
    const response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error', dispatcher: request.dispatcher });
    if (log) {
      log.status = response.status;
    }
    if (!response.ok) {
      log?.step('http');
      await response.body?.cancel();
      throw new ResponsesApiError(`Image request to ${endpoint} failed with HTTP ${response.status}.`, response.status);
    }
    log?.step('response');
    const result = await readImageResult(response);
    log?.step('image-validation');
    return decodeGeneratedImage(result, request.sizeLimit, log);
  } catch (error) {
    request.signal?.throwIfAborted();
    if (deadline.aborted) {
      log?.step('timeout');
      throw new ResponsesApiError(`Image request to ${endpoint} timed out after ${timeoutMs} ms.`);
    }
    throw error;
  }
}
