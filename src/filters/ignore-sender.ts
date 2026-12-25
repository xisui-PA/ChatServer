import { ConversationMessage, IncomingMessage } from '../messagers/interface';
import { SenderIdSource } from './ignore-file';
import { FilterAdapter, FilterOutcome } from './interface';
import { isFunction, isRecord, isString } from '../type-guards';

/**
 * Distinguishes a dynamic source from a fixed list of sender IDs.
 */
function isSenderIdSource(value: readonly string[] | SenderIdSource): value is SenderIdSource {
  return isFunction((value as SenderIdSource).getSenderIds);
}

/**
 * Removes listed senders from snapshots and denies only when no incoming sources remain.
 *
 * The list may be fixed or come from a {@link SenderIdSource} such as `IgnoreFile`, which
 * lets the list change while the server is running.
 */
export class IgnoreSenderFilter implements FilterAdapter {
  public readonly name = 'ignore-sender';

  private readonly source: SenderIdSource;

  public constructor(senderIds: readonly string[] | SenderIdSource) {
    this.source = isSenderIdSource(senderIds)
      ? senderIds
      : { getSenderIds: () => new Set(senderIds) };
  }

  public async shouldReply(message: IncomingMessage): Promise<FilterOutcome> {
    const messages = await this.selectMessages(message.messages ?? [message]);
    return messages.some((item) => !item.isSelf) ? FilterOutcome.Optional : FilterOutcome.Denied;
  }

  public async selectMessages(messages: readonly ConversationMessage[], ignoredSenderIds?: Set<string>): Promise<readonly ConversationMessage[]> {
    const senderIds = await this.source.getSenderIds();
    if (ignoredSenderIds) {
      for (const id of senderIds) {
        ignoredSenderIds.add(id);
      }
    }
    return messages.filter((item) => !senderIds.has(item.senderId));
  }
}

/** Keep the comment without mutating the queued original, which may be evaluated again. */
export function redactIgnoredQuote(message: ConversationMessage, ignored: ReadonlySet<string>): ConversationMessage {
  const quote = message.quote;
  if (!quote?.senderId || !ignored.has(quote.senderId)) {
    return message;
  }
  return { ...message, quote: undefined, images: message.images?.filter(image => image.id !== quote.imageId) };
}

/** WeChat also carries the native quote in its metadata envelope and message rows. */
export function redactIgnoredMetadata(metadata: IncomingMessage['metadata'], ignored: ReadonlySet<string>,
  latestSenderId?: string): IncomingMessage['metadata'] {
  if (!metadata || !ignored.size) {
    return metadata;
  }
  const blocked = (value: unknown) => isRecord(value) && isString(value.senderId) && ignored.has(value.senderId);
  // An ignore-list reload can remove the latest message while an earlier one still needs a reply.
  if (blocked(metadata) || (latestSenderId !== undefined && ignored.has(latestSenderId))) {
    const { wechatAccount, wechatUsername, accountId, threadId } = metadata;
    return { wechatAccount, wechatUsername, accountId, threadId };
  }
  const redact = (row: Readonly<Record<string, unknown>>) => {
    if (!blocked(row.quote)) {
      return row;
    }
    const copy = { ...row };
    delete copy.quote;
    return copy;
  };
  const clean = redact(metadata);
  return Array.isArray(clean.messages) ? {
    ...clean, messages: clean.messages.filter(row => !blocked(row)).map(row => isRecord(row) ? redact(row) : row)
  } : clean;
}
