import {
  CONVERSATION_TEXT_TOKENS, IMAGE_TOKEN_RESERVE, MAX_VIDEO_DURATION_SECONDS,
  MESSAGER_CONTEXT_TOKENS, MODEL_INPUT_TOKENS, VIDEO_TRANSCRIPT_TOKENS
} from '../limit';
import { ConversationMessage, IncomingMessage } from '../messagers/interface';
import { boundedText, modelInputTokens } from './input-budget';
import { countTokens } from './tokens';

/** Reserves the complete bounded conversation and transcript text before admitting video images. */
export function videoTokenBudget(message: IncomingMessage, instructions = '', tools: unknown = [], parts: readonly unknown[] = []): number {
  const background = JSON.stringify({ memory: message.memory,
    additionalContext: message.additionalContext ? boundedText(message.additionalContext, MESSAGER_CONTEXT_TOKENS) : undefined });
  return Math.max(0, MODEL_INPUT_TOKENS - modelInputTokens(background, instructions, tools) -
    CONVERSATION_TEXT_TOKENS - VIDEO_TRANSCRIPT_TOKENS - modelInputTokens(JSON.stringify(parts, (key, value: unknown) =>
    key === 'image_url' ? '[image]' : value), '') -
    parts.filter((part) => typeof part === 'object' && part !== null && 'type' in part && part.type === 'input_image').length * IMAGE_TOKEN_RESERVE);
}

/** Includes source labels as well as image reserves; longer source IDs admit fewer frames. */
export function videoFrameCost(source: ConversationMessage, videoId: string): number {
  return IMAGE_TOKEN_RESERVE + modelInputTokens(JSON.stringify({ imageId: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`,
    messageId: source.id, senderId: source.senderId, senderName: source.senderName, timestamp: source.timestamp,
    videoId, videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS }), '') +
    modelInputTokens(JSON.stringify({ imageId: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`, videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS }), '') + 32;
}

export function videoFrameReferenceCost(videoId: string): number {
  return countTokens(JSON.stringify({ id: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`,
    videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS })) + 16;
}
