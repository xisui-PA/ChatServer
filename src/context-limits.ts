import * as base from './limit';

export type TokenUsageMode = 'low' | 'high' | 'xhigh';
export const DEFAULT_TOKEN_USAGE_MODE: TokenUsageMode = 'high';

// Only context sizes belong here. Item counts, per-image cost, protocol limits,
// retention periods and the public reply length are independent of this scale.
const sizes = {
  conversationTextTokens: base.CONVERSATION_TEXT_TOKENS,
  conversationMetadataTokens: base.CONVERSATION_METADATA_TOKENS,
  messageTextTokens: base.MESSAGE_TEXT_TOKENS,
  minMessageTextTokens: base.MIN_MESSAGE_TEXT_TOKENS,
  conversationIdTokens: base.CONVERSATION_ID_TOKENS,
  senderNameTokens: base.SENDER_NAME_TOKENS,
  messagerContextTokens: base.MESSAGER_CONTEXT_TOKENS,
  memoryTokenLimit: base.DEFAULT_MEMORY_TOKEN_LIMIT,
  memoryNoteTokens: base.MEMORY_NOTE_TOKENS,
  maxMemoryNoteChars: base.MAX_MEMORY_NOTE_CHARS,
  toolResultTokens: base.TOOL_RESULT_TOKENS,
  maxToolOutputChars: base.MAX_TOOL_OUTPUT_CHARS,
  maxWebTextChars: base.MAX_WEB_TEXT_CHARS,
  maxWebTitleChars: base.MAX_WEB_TITLE_CHARS,
  maxSearchSnippetChars: base.MAX_SEARCH_SNIPPET_CHARS,
  maxSearchTitleChars: base.MAX_SEARCH_TITLE_CHARS,
  cachedImageReferenceTokens: base.CACHED_IMAGE_REFERENCE_TOKENS,
  cachedVideoReferenceTokens: base.CACHED_VIDEO_REFERENCE_TOKENS
};

// These are application ceilings, independent of the mode's default allocation.
const caps = {
  modelInputTokens: base.MODEL_INPUT_TOKENS,
  maxMemoryTokenLimit: base.MAX_MEMORY_TOKEN_LIMIT
};

type ContextSizes = typeof sizes & typeof caps;
export type ContextOverrides = Partial<ContextSizes>;
export type ContextLimits = Readonly<ContextSizes & { mode: TokenUsageMode }>;

// History grows over time. The same 30-message snapshot, short sender names
// and search labels need much less room than the accumulated conversation.
const low = Object.freeze({ ...sizes, ...caps });
const high = Object.freeze({
  ...low,
  conversationTextTokens: 16_000,
  conversationMetadataTokens: 3_000,
  messageTextTokens: 4_000,
  minMessageTextTokens: 1_000,
  messagerContextTokens: 4_000,
  memoryTokenLimit: 180_000,
  memoryNoteTokens: 1_000,
  maxMemoryNoteChars: 6_000,
  toolResultTokens: 12_000,
  maxToolOutputChars: 48_000,
  maxWebTextChars: 30_000,
  cachedImageReferenceTokens: 2_000,
  cachedVideoReferenceTokens: 2_000
});
const xhigh = Object.freeze({
  ...low,
  conversationTextTokens: 32_000,
  conversationMetadataTokens: 6_000,
  messageTextTokens: 8_000,
  minMessageTextTokens: 2_000,
  messagerContextTokens: 8_000,
  memoryTokenLimit: base.MAX_MEMORY_TOKEN_LIMIT,
  memoryNoteTokens: 2_000,
  maxMemoryNoteChars: 12_000,
  toolResultTokens: 16_000,
  maxToolOutputChars: 64_000,
  maxWebTextChars: 40_000,
  cachedImageReferenceTokens: 4_000,
  cachedVideoReferenceTokens: 4_000
});

const presets = { low, high, xhigh };
export const LOW_CONTEXT: ContextLimits = Object.freeze({ ...presets.low, mode: 'low' });
export const CONTEXT_MAXIMUMS = xhigh;

/** Overrides can select any supported size regardless of the active preset. */
export function resolveContextLimits(mode: TokenUsageMode = DEFAULT_TOKEN_USAGE_MODE, overrides: ContextOverrides = {}): ContextLimits {
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(CONTEXT_MAXIMUMS, key) || !Number.isSafeInteger(value) || value <= base.TRUNCATION_MARKER_TOKENS) {
      throw new Error(`Invalid contextLimits.${key}: expected a known size and a positive integer greater than ${base.TRUNCATION_MARKER_TOKENS}.`);
    }
    const maximum = CONTEXT_MAXIMUMS[key as keyof ContextSizes];
    if (value > maximum) {
      throw new Error(`contextLimits.${key} must not exceed ${maximum}.`);
    }
  }
  const limits = { ...presets[mode], ...overrides, mode };
  if (limits.conversationMetadataTokens >= limits.conversationTextTokens) {
    throw new Error('contextLimits.conversationMetadataTokens must be smaller than conversationTextTokens.');
  }
  // Leave room for the snapshot, context, transcript, and the normal prompt and tool definitions.
  // Media and unusually large instructions are also measured against each actual request.
  const reserved = limits.conversationTextTokens + limits.messagerContextTokens +
    base.VIDEO_TRANSCRIPT_TOKENS + base.MODEL_REQUEST_OVERHEAD_TOKENS;
  if (limits.modelInputTokens < reserved + base.MIN_MEMORY_TOKEN_LIMIT) {
    throw new Error(`contextLimits.modelInputTokens must be at least ${reserved + base.MIN_MEMORY_TOKEN_LIMIT} for the configured snapshot, context and request overhead.`);
  }
  limits.maxMemoryTokenLimit = Math.min(limits.maxMemoryTokenLimit, limits.modelInputTokens - reserved);
  if (overrides.memoryTokenLimit === undefined) {
    limits.memoryTokenLimit = Math.min(limits.memoryTokenLimit, limits.maxMemoryTokenLimit);
  }
  if (limits.memoryTokenLimit < base.MIN_MEMORY_TOKEN_LIMIT || limits.memoryTokenLimit > limits.maxMemoryTokenLimit) {
    throw new Error(`contextLimits.memoryTokenLimit must be between ${base.MIN_MEMORY_TOKEN_LIMIT} and ${limits.maxMemoryTokenLimit} for the configured modelInputTokens and maxMemoryTokenLimit.`);
  }
  return Object.freeze(limits);
}
