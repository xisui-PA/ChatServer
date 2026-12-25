import { IMAGE_TOKEN_RESERVE, MODEL_INPUT_TOKENS, TRUNCATION_MARKER_TOKENS } from '../limit';
import { LOW_CONTEXT } from '../context-limits';
import { ResponseItem } from './responses-client';
import { countTokens, limitTextTokens } from './tokens';
import { isObject, isString } from '../type-guards';

/** Truncates text without breaking Unicode and explicitly marks lost context. */
export function boundedText(text: string, tokens: number): string {
  return countTokens(text) <= tokens ? text : `${limitTextTokens(text, Math.max(1, tokens - TRUNCATION_MARKER_TOKENS))}\n[truncated]`;
}

/** Use the same attribution for a message, its media labels and their token estimates. */
export function boundedSender(source: { senderId: string; senderName?: string }, limits = LOW_CONTEXT) {
  const name = source.senderName?.trim();
  return {
    senderId: boundedText(source.senderId, limits.conversationIdTokens),
    senderName: name ? boundedText(name, limits.senderNameTokens) : undefined
  };
}

/** Counts serialized text and reserves space for native image parts, excluding base64. */
export function modelInputTokens(input: string | readonly ResponseItem[], instructions: string, tools: unknown = []): number {
  let images = 0;
  const json = JSON.stringify({ input, instructions, tools }, (key, value: unknown) => {
    if (isObject(value) && 'type' in value &&
      value.type === 'image_generation_call' && 'result' in value && isString(value.result)) {
      images += 1;
      return { ...value, result: '[generated image]' };
    }
    if (key === 'image_url') {
      images += 1;
      return '[image]';
    }
    return value;
  });
  return countTokens(json) + images * IMAGE_TOKEN_RESERVE;
}

/** Fails locally rather than submitting an oversized prompt to a provider. */
export function assertInputBudget(input: string | readonly ResponseItem[], instructions: string, tools?: unknown, limit = MODEL_INPUT_TOKENS): void {
  if (modelInputTokens(input, instructions, tools) > limit) {
    throw new Error(`Model input exceeds the application's ${limit}-token budget.`);
  }
}
