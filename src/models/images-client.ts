import { MAX_ENCODED_IMAGE_BYTES, MAX_ENCODED_MEDIA_BYTES, MAX_IMAGE_BYTES, MAX_MEDIA_BYTES, MEDIA_RESPONSE_OVERHEAD_BYTES } from '../limit';
import { ImageFile } from '../messagers/interface';
import { isRecord, isString } from '../type-guards';
import { decodeGeneratedImage, ImageCallLog, parseImageConversionCmd } from './image-generation';
import { convertMediaFile } from './media-conversion';
import type { ModelEndpoint } from './model-http';
import { ResponsesApiError, resolveModelTimeoutMs } from './responses-client';

export interface ImageInput {
  log?: ImageCallLog;
  prompt: string;
  references: readonly ImageFile[];
  sizeLimit: string;
  /** Optional request preference. Always validate the actual returned bytes. */
  format?: 'png' | 'jpeg';
  seed?: number;
  imageConversionCmd?: string;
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
async function readImageResult(response: Response, converting: boolean, log?: ImageCallLog): Promise<string> {
  const limit = (converting ? MAX_ENCODED_MEDIA_BYTES : MAX_ENCODED_IMAGE_BYTES) + MEDIA_RESPONSE_OVERHEAD_BYTES;
  const maxBytes = converting ? MAX_MEDIA_BYTES : MAX_IMAGE_BYTES;
  const oversized = (length: string) => {
    log?.step('response-size');
    return new Error(`Image response ${length} exceeds the ${limit}-byte JSON limit for a ${maxBytes / 1024 / 1024} MiB image.`);
  };
  if (!response.body) {
    log?.step('response-missing');
    throw new Error(`Image response has no body (HTTP ${response.status}).`);
  }
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    await response.body.cancel();
    throw oversized(`Content-Length of ${length} bytes`);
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
        throw oversized(`of at least ${total} bytes`);
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) {
    log?.step('response-missing');
    throw new Error(`Image response body is empty (HTTP ${response.status}).`);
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
  const conversion = parseImageConversionCmd(request.imageConversionCmd);
  const editing = request.references.length > 0;
  const endpoint = editing ? 'images/edits' : 'images/generations';
  const url = `${request.baseUrl.replace(/\/+$/, '')}/${endpoint}`;
  const fields = {
    model: request.model, prompt: request.prompt, n: 1, size: request.size ?? 'auto',
    ...(request.seed === undefined ? {} : { seed: request.seed }),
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
  let result: string;
  log?.request(timeoutMs, request.sizeLimit, request.seed);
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
    result = await readImageResult(response, conversion !== undefined, log);
  } catch (error) {
    request.signal?.throwIfAborted();
    if (deadline.aborted) {
      log?.step('timeout');
      throw new ResponsesApiError(`Image request to ${endpoint} timed out after ${timeoutMs} ms.`);
    }
    throw error;
  }
  log?.step('image-validation');
  const image = decodeGeneratedImage(result, request.sizeLimit, log, conversion ? MAX_MEDIA_BYTES : MAX_IMAGE_BYTES);
  if (!conversion) {
    return image;
  }
  log?.step('conversion');
  const converted = await convertMediaFile('Image', image, conversion, request.signal);
  request.signal?.throwIfAborted();
  log?.step('converted-image-validation');
  return decodeGeneratedImage(converted.toString('base64'), request.sizeLimit, log);
}
