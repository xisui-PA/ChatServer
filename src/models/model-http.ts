import { Agent, Dispatcher1Wrapper } from 'undici';
import { DEFAULT_MODEL_TIMEOUT_MS } from '../limit';
import type { ProviderConfig } from './model-store';

/** Shared connection settings for chat, speech and image requests. */
export interface ModelEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs?: number;
  dispatcher?: RequestInit['dispatcher'];
}

/** One connection pool per registry or CLI run. Each request still has its own abort deadline. */
export function createModelDispatcher(providers: readonly ProviderConfig[], overrideMs = 0): RequestInit['dispatcher'] {
  const timeoutMs = providers.reduce((max, provider) =>
    Math.max(max, provider.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS), overrideMs) || DEFAULT_MODEL_TIMEOUT_MS;
  const agent = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  // Node 22 and 24 can use the older Undici dispatcher protocol.
  const dispatcher = Number(process.versions.undici?.split('.')[0]) >= 8 ? agent : new Dispatcher1Wrapper(agent);
  return dispatcher as unknown as RequestInit['dispatcher'];
}
