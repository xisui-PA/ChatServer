import { IMAGE_TOKEN_RESERVE, MAX_VIDEO_DURATION_SECONDS, VIDEO_TRANSCRIPT_TOKENS } from '../limit';
import { LOW_CONTEXT } from '../context-limits';
import { localSourceTime } from '../local-time';
import { modelMemory } from '../conversations/memory-format';
import { ConversationMessage, IncomingMessage } from '../messagers/interface';
import { boundedSender, boundedText, modelInputTokens } from './input-budget';
import { countTokens } from './tokens';

/** Conservative fallback for standalone reads without a rendered request or runtime budget. */
export function videoTokenBudget(message: IncomingMessage): number {
  const limits = message.contextLimits ?? LOW_CONTEXT;
  const background = JSON.stringify({ memory: message.memory && modelMemory(message.memory),
    additionalContext: message.additionalContext ? boundedText(message.additionalContext, limits.messagerContextTokens) : undefined });
  return Math.max(0, limits.modelInputTokens - modelInputTokens(background, '') -
    limits.conversationTextTokens - VIDEO_TRANSCRIPT_TOKENS);
}

/** Includes source labels as well as image reserves; longer source IDs admit fewer frames. */
export function videoFrameCost(source: ConversationMessage, videoId: string, limits = LOW_CONTEXT): number {
  return IMAGE_TOKEN_RESERVE + modelInputTokens(JSON.stringify({ imageId: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`,
    messageId: source.id, ...boundedSender(source, limits), timestamp: localSourceTime(source.timestamp),
    videoId, videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS }), '') +
    modelInputTokens(JSON.stringify({ imageId: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`, videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS }), '') + 32;
}

export function videoFrameReferenceCost(videoId: string): number {
  return countTokens(JSON.stringify({ id: `${videoId}:frame@${MAX_VIDEO_DURATION_SECONDS}.999999`,
    videoTimestampSeconds: MAX_VIDEO_DURATION_SECONDS })) + 16;
}
