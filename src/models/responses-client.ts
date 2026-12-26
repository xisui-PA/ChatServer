import { DEFAULT_MODEL_TIMEOUT_MS, MAX_TIMER_MS } from '../limit';
import { ApiToolDefinition, ToolDefinition } from '../tools/interface';
import { isNumber, isRecord, isString } from '../type-guards';

/** Validates durations against Node's timer range, including programmatic callers. */
export function resolveModelTimeoutMs(value: unknown = DEFAULT_MODEL_TIMEOUT_MS): number {
  if (!isNumber(value) || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new Error(`Model timeout must be an integer from 1 to ${MAX_TIMER_MS} milliseconds.`);
  }
  return value;
}

/** A Responses API input/output item, preserved across tool round trips. */
export type ResponseItem = Record<string, unknown>;

/** A provider citation retained for delivery alongside the generated answer. */
export interface ResponseCitation {
  url: string;
}

/**
 * Options for a single OpenAI Responses API call.
 */
export interface ResponseRequest {
  /** Base URL of the API, for example `https://api.openai.com/v1`. */
  baseUrl: string;
  /** Model identifier, for example `gpt-4.1-mini`. */
  model: string;
  /** Bearer token used for authorization. */
  apiKey: string;
  /** Prompt or conversation input sent as `input`. */
  input: string | readonly ResponseItem[];
  /** Tools available this round. An empty array keeps the tool cycle stateless after the last call. */
  tools?: readonly (ToolDefinition | ApiToolDefinition)[];
  /** Disable further tool calls when the per-reply budget has been consumed. */
  toolChoice?: 'auto' | 'none';
  /** Provider-side cap on built-in calls within this response. */
  maxToolCalls?: number;
  /** Optional system instructions. */
  instructions?: string;
  /** Explicit reasoning effort; omitted preserves provider/model defaults. */
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Request timeout in milliseconds. Defaults to 5 minutes. */
  timeoutMs?: number;
  /** Optional caller cancellation, in addition to the request timeout. */
  signal?: AbortSignal;
}

/**
 * Result of a Responses API call.
 */
export interface ResponseResult {
  /** Response identifier, when the server returned one. */
  id?: string;
  /** Concatenated text from the response's output items. */
  outputText: string;
  /** HTTP(S) sources cited in output text annotations. */
  citations: readonly ResponseCitation[];
  /** Complete decoded response body. */
  raw: unknown;
}

/**
 * Raised when a Responses API call fails.
 */
export class ResponsesApiError extends Error {
  public readonly status?: number;
  public readonly body?: string;

  public constructor(message: string, status?: number, body?: string) {
    super(message);
    this.name = 'ResponsesApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * Builds the endpoint used for Responses API calls.
 */
export function responsesEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/responses`;
}

/**
 * Extracts assistant text from a Responses API payload.
 *
 * Handles the documented `output` array with `output_text` content parts, and falls
 * back to a top-level `output_text` string for compatible servers that use it.
 */
export function extractOutputText(payload: unknown): string {
  if (!isRecord(payload)) {
    return '';
  }

  if (isString(payload.output_text)) {
    return payload.output_text.trim();
  }

  if (!Array.isArray(payload.output)) {
    return '';
  }

  const parts: string[] = [];
  for (const item of payload.output) {
    if (!isRecord(item) || !Array.isArray(item.content)) {
      continue;
    }
    for (const content of item.content) {
      if (isRecord(content) && content.type === 'output_text' && isString(content.text)) {
        parts.push(content.text);
      }
    }
  }

  return parts.join('\n').trim();
}

/** Retains URL citations even when generated text uses provider-specific markers. */
export function extractCitations(payload: unknown): ResponseCitation[] {
  if (!isRecord(payload) || !Array.isArray(payload.output)) {
    return [];
  }
  const urls = new Set<string>();
  for (const item of payload.output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) {
      continue;
    }
    for (const content of item.content) {
      if (!isRecord(content) || content.type !== 'output_text' || !Array.isArray(content.annotations)) {
        continue;
      }
      for (const annotation of content.annotations) {
        if (!isRecord(annotation) || annotation.type !== 'url_citation' || !isString(annotation.url)) {
          continue;
        }
        try {
          const url = new URL(annotation.url);
          if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
            urls.add(url.href);
          }
        } catch {
          // Ignore malformed citation URLs rather than rendering them as links.
        }
      }
    }
  }
  return [...urls].map((url) => ({ url }));
}

/**
 * Sends one prompt through the Responses API and returns the text it produced.
 */
export async function createResponse(request: ResponseRequest): Promise<ResponseResult> {
  const url = responsesEndpoint(request.baseUrl);
  const timeoutMs = resolveModelTimeoutMs(request.timeoutMs);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  request.signal?.addEventListener('abort', cancel, { once: true });
  if (request.signal?.aborted) {
    controller.abort();
  }
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const body: Record<string, unknown> = {
    model: request.model,
    input: request.input
  };
  if (request.tools !== undefined) {
    // Tool history is replayed locally, including on the final round with no tools left.
    body.store = false;
  }
  if (request.tools?.length) {
    body.tools = request.tools;
    body.tool_choice = request.toolChoice ?? 'auto';
    body.include = ['reasoning.encrypted_content'];
    if (request.maxToolCalls !== undefined) {
      body.max_tool_calls = request.maxToolCalls;
    }
  }
  if (request.reasoningEffort !== undefined) {
    body.reasoning = { effort: request.reasoningEffort };
  }
  if (request.instructions !== undefined) {
    body.instructions = request.instructions;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${request.apiKey}`,
    ...request.headers
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const text = await response.text();

    if (!response.ok) {
      throw new ResponsesApiError(
        `Request to ${url} failed with HTTP ${response.status} ${response.statusText}.`,
        response.status,
        text
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ResponsesApiError(
        `Response from ${url} was not valid JSON: ${(error as Error).message}`,
        response.status,
        text
      );
    }

    if (isRecord(parsed) && ((parsed.error !== undefined && parsed.error !== null) || parsed.status === 'failed' || parsed.status === 'incomplete')) {
      throw new ResponsesApiError(`Response from ${url} did not complete successfully.`, response.status);
    }
    const result: ResponseResult = { outputText: extractOutputText(parsed), citations: extractCitations(parsed), raw: parsed };
    if (isRecord(parsed) && isString(parsed.id)) {
      result.id = parsed.id;
    }
    return result;
  } catch (error) {
    if (error instanceof ResponsesApiError) {
      throw error;
    }
    if (request.signal?.aborted) {
      throw new ResponsesApiError(`Request to ${url} was cancelled.`);
    }
    if ((error as Error).name === 'AbortError') {
      throw new ResponsesApiError(`Request to ${url} timed out after ${timeoutMs} ms.`);
    }
    throw new ResponsesApiError(`Request to ${url} failed: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
  }
}
