import type { CachedImage } from '../conversations/image-store';
import type { AudioFile, ImageFile } from '../messagers/interface';
import type { ImageCallLog } from '../models/image-generation';
import { isRecord, isString } from '../type-guards';

/** Native image attachments are kept separate from JSON tool output. */
export class ToolImageResult {
  public constructor(public readonly images: readonly CachedImage[], public readonly data?: unknown) {}
}

/** An outgoing attachment for delivery, never serialized into function output. */
export class GeneratedImageResult {
  public constructor(public readonly image: ImageFile) {}
}

/** Only the delivery pipeline gets the recording. */
export class GeneratedMusicResult {
  public constructor(public readonly audio: AudioFile) {}
}

/** A function declaration sent to a model through the Responses API. */
export interface ToolDefinition {
  type: 'function';
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
  strict: true;
}

/** Provider-hosted tool configuration, forwarded with its provider-specific options. */
export interface ApiToolDefinition {
  readonly type: string;
  readonly [option: string]: unknown;
}

/** Local tool selection accepts a registered name or its explicit type form. */
export type LocalToolSpec = string | { readonly type: string };

/** Hosted tool selection accepts a type shorthand or a provider configuration object. */
export type ApiToolSpec = string | ApiToolDefinition;

/** An application-managed capability returning JSON data or native image attachments. */
export interface Tool {
  readonly definition: ToolDefinition;
  execute(args: unknown, signal?: AbortSignal, context?: ToolExecutionContext): Promise<unknown>;
}

export interface ToolExecutionContext {
  imageCall?: ImageCallLog;
  /** Headroom for the complete result, including its text and native images. */
  resultTokenBudget?: number;
  /** Native image headroom remaining after the current model history and result text reserve. */
  imageTokenBudget?: number;
}

/** Validates an argument object before a tool accesses any fields. */
export function toolArguments(args: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(args)) {
    throw new Error('Tool arguments must be a JSON object.');
  }
  const record = args as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key))) {
    throw new Error('Unknown tool argument.');
  }
  return record;
}

/** Reads a bounded, nonempty string argument. */
export function stringArgument(args: Record<string, unknown>, name: string, maxLength: number): string {
  const value = args[name];
  if (!isString(value) || !value.trim() || value.length > maxLength) {
    throw new Error(`${name} must be a nonempty string of at most ${maxLength} characters.`);
  }
  return value.trim();
}
