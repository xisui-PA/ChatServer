import { ConversationMessage, IncomingMessage } from '../messagers/interface';
import type { Trace } from '../verbose-log';

/**
 * Decision from an individual filter or a chain of filters.
 * Optional delegates to the next filter, or to the reply model if all abstain.
 */
export enum FilterOutcome {
  Allowed = 'allowed',
  Denied = 'denied',
  Optional = 'optional'
}

/**
 * Decides whether an inbound message should be replied to.
 *
 * Filters are evaluated in order and the first decisive result wins.
 */
export interface FilterAdapter {
  /** Human-readable adapter name, used in logs. */
  readonly name: string;
  /** Remove excluded sources and report ignored senders for this turn's quotes and cached media. */
  selectMessages?(messages: readonly ConversationMessage[], ignoredSenderIds?: Set<string>): Promise<readonly ConversationMessage[]>;
  /** Decides whether `message` should be replied to. */
  shouldReply(message: IncomingMessage): FilterOutcome | Promise<FilterOutcome>;
}

/**
 * Result of evaluating a chain of filters.
 */
export interface FilterEvaluation {
  outcome: FilterOutcome;
  /** Name of the filter that produced the decision, when there was one. */
  decidedBy?: string;
  /** Evaluation failed closed; the caller may retry before attempting delivery. */
  error?: unknown;
}

/**
 * Runs filters in order and returns the first decisive outcome.
 *
 * A filter that throws is treated as `FilterOutcome.Denied` (fail closed) so a broken filter
 * cannot accidentally allow messages through.
 */
export async function evaluateFilters(
  filters: readonly FilterAdapter[],
  message: IncomingMessage,
  trace?: Trace
): Promise<FilterEvaluation> {
  for (const [index, filter] of filters.entries()) {
    let result: FilterOutcome;

    try {
      trace?.(`filter ${index + 1} started`);
      result = await filter.shouldReply(message);
    } catch (error) {
      trace?.(`filter ${index + 1} failed`);
      return { outcome: FilterOutcome.Denied, decidedBy: filter.name, error };
    }
    trace?.(`filter ${index + 1} outcome=${result}`);

    if (result !== FilterOutcome.Optional) {
      return { outcome: result, decidedBy: filter.name };
    }

    // Optional: abstain and let the next filter decide.
  }

  return { outcome: FilterOutcome.Optional };
}
