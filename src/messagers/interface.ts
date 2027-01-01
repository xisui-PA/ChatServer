import type { ContextLimits } from '../context-limits';
import { ConversationMemory } from '../conversations/interface';
import type { ConversationImageAccess } from '../conversations/image-store';
import type { ConversationVideoAccess } from '../conversations/video-store';
import type { VideoTranscriptionAccess } from '../models/video-transcriber';

/** Distinguishes media that may become available from terminal failures. */
export type ImageLoadResult =
  | { status: 'ready'; dataUrl: string }
  | { status: 'pending' | 'unavailable' };

/** Lazily retrieves a base64 image data URL without exposing transport credentials. */
export interface IncomingImage {
  id: string;
  /** Present for a sampled video frame; seconds from the start of its video. */
  videoId?: string;
  videoTimestampSeconds?: number;
  /** Legacy undefined means unavailable; pending media must be explicitly labeled. */
  load(signal?: AbortSignal): Promise<string | ImageLoadResult | undefined>;
}

/** Decoded audio for a multipart transcription request; never stored in conversation memory. */
export interface AudioFile {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}

/** Generated image bytes, kept outside the model's JSON reply and conversation memory. */
export interface ImageFile {
  data: Uint8Array;
  filename: string;
  mimeType: string;
}

export type AudioLoadResult =
  | { status: 'ready'; audio: AudioFile }
  | { status: 'pending' }
  | { status: 'unavailable'; reason?: string };

/** A voice message whose media is fetched only when processing its conversation. */
export interface IncomingAudio {
  id: string;
  load(signal?: AbortSignal): Promise<AudioLoadResult>;
}

export interface VideoFile {
  data: Uint8Array;
}

export type VideoLoadResult =
  | { status: 'ready'; video: VideoFile }
  | { status: 'pending' }
  | { status: 'unavailable'; reason?: string };

/** Serializable WeChat source locator, fenced to its original signed-in identity. */
export interface VideoSource {
  type: 'wechat';
  accountId: string;
  username: string;
  messageId: string;
}

/** Video playback bytes fetched only when frames are needed. */
export interface IncomingVideo {
  id: string;
  /** Stable source identity for bounded retries across rebuilt model snapshots. */
  retryIdentity?: object;
  /** Serializable transport reference; never exposed in model input. */
  source?: VideoSource;
  load(signal?: AbortSignal): Promise<VideoLoadResult>;
}

/** Excerpt carried by a reply. Its author and text are separate from the new comment. */
export interface MessageQuote {
  state: 'embedded' | 'missing' | 'unsupported' | 'recalled';
  type?: string;
  senderId?: string;
  senderName?: string;
  isSelf?: boolean;
  text?: string;
  imageId?: string;
}

/** One source message in a conversation, with its original author and time. */
export interface ConversationMessage {
  /** Stable ID used by memory notes to cite this source message. */
  id?: string;
  /** Message text. */
  text: string;
  quote?: MessageQuote;
  /** Adapter-owned address of this message, never included in model input. */
  quoteTarget?: { threadId: string; messageId: string; serverId: string };
  /** Adapter-specific identifier for the sender (connection, user, etc.). */
  senderId: string;
  /** Optional display name for conversational context; never an authorization key. */
  senderName?: string;
  /** Context from our account; never independently triggers a reply. */
  isSelf?: boolean;
  /** Original timestamp, when supplied by the adapter. */
  timestamp?: string;
  /** Images belonging to this source message, loaded only for model processing. */
  images?: readonly IncomingImage[];
  /** Optional voice input, transcribed before model filters and replies. */
  audio?: IncomingAudio;
  /** Optional video input, sampled into timestamped images without transcribing audio. */
  video?: IncomingVideo;
}

/** A message or conversation snapshot normalized for the processing pipeline. */
export interface IncomingMessage extends ConversationMessage {
  /** Reserved commands run outside the conversation queue. */
  command?: '/sum' | '/status';
  /** Operator instruction for a scheduled turn. Snapshot sources remain chat context only. */
  taskPrompt?: string;
  /** Startup budgets used by filters, repliers, and their media tools. */
  contextLimits?: ContextLimits;
  /** Individual source messages in the current bundle or turn, in order. */
  messages?: readonly ConversationMessage[];
  /** Earlier snapshots declined by a filter. Only use these to interpret the current turn. */
  ignoredMessages?: readonly ConversationMessage[];
  /** Pruned, persistent conversation notes and confirmed sent replies. */
  memory?: ConversationMemory;
  /** Server-scoped image cache; its methods and bytes are never serialized into JSON context. */
  imageAccess?: ConversationImageAccess;
  /** Server-scoped retained video references and playback files, outside model JSON. */
  videoAccess?: ConversationVideoAccess;
  /** Configured STT capability, bound by the server; never serialized into model input. */
  videoTranscription?: VideoTranscriptionAccess;
  /** Server-owned artifact sink; persists generated images independently of final reply success. */
  onGeneratedImages?: (images: readonly ImageFile[]) => Promise<void>;
  /** Optional operator-written background from the messager's context file. */
  additionalContext?: string;
  /** Optional channel or room the message belongs to. */
  channel?: string;
  /** Adapter-specific metadata, e.g. the remote IP address. */
  metadata?: Readonly<Record<string, unknown>>;
}

/** All sources in chronological order for shared budgets, media access and memory provenance. */
export function snapshotSources(message: IncomingMessage): readonly ConversationMessage[] {
  const current = message.messages ?? [message];
  return message.ignoredMessages?.length ? [...message.ignoredMessages, ...current] : current;
}

/**
 * A message the server asks the messager adapter to deliver.
 */
export interface OutgoingMessage {
  /** Message text to deliver. */
  text: string;
  /** Snapshot message selected for a native quoted text reply. */
  quoteMessageId?: string;
  /** Model-selected voice output; text is the spoken transcript and memory record. */
  voice?: boolean;
  /** Synthesized and padded speech, attached by the server before delivery. */
  audio?: AudioFile;
  /** Generated recording sent as audio without speech synthesis. */
  music?: AudioFile;
  /** Provider-generated images to deliver with the optional text caption. */
  images?: readonly ImageFile[];
  /** Cache IDs assigned by the server, retained in confirmed reply memory. */
  imageIds?: readonly string[];
  /** Optional channel or room to target. */
  channel?: string;
  /**
   * When true, deliver only to the sender of the originating message.
   * Defaults to false, which lets adapters broadcast the reply.
   */
  direct?: boolean;
}

/**
 * Callback the server registers with a {@link MessagerAdapter}.
 */
export type MessageHandler = (message: IncomingMessage) => void;

/** A submitted reply may still appear in the incoming stream despite a failed confirmation. */
export class UnconfirmedDeliveryError extends Error {
  public constructor(
    message?: string,
    options?: ErrorOptions,
    /** Aborts on definitive rejection. Release the watch when the echo is no longer expected. */
    public readonly lateFailure?: { signal: AbortSignal; dispose(): void }
  ) {
    super(message, options);
  }
}

/** Locally observed adapter health; reading it must not make network requests. */
export interface MessagerStatus {
  active: boolean;
  /** When one incoming message event was successfully read and dispatched. */
  lastEventAt?: string;
  /** When the transport last connected a receive stream. */
  lastStreamConnectedAt?: string;
  /** Last chunk or heartbeat comment received on the stream. */
  lastStreamActivityAt?: string;
  consecutiveFailures?: number;
  lastError?: string;
  lastErrorAt?: string;
}

/**
 * Transport abstraction: receives messages from some source and sends replies back.
 *
 * Implementations are responsible for their own transport (WebSocket, stdin/stdout,
 * event streams, a message queue, ...). The server only depends on this interface.
 */
export interface MessagerAdapter {
  /** Human-readable adapter name, used in logs. */
  readonly name: string;
  /** Calls beforeSend immediately before submitting command text, after all queue and login checks. */
  readonly signalsCommandSubmission?: boolean;
  /**
   * Starts listening and invokes `handler` for every inbound message.
   * Called once by the server after construction.
   */
  start(handler: MessageHandler): void | Promise<void>;
  /**
   * Delivers a reply that corresponds to an inbound message.
   * Implementations decide how to route it (e.g. broadcast or direct reply).
   * After any queue wait, call beforeSend before starting delivery. It can throw to skip a stale reply.
   * Throw UnconfirmedDeliveryError if the reply may have reached the chat.
   */
  reply(
    message: IncomingMessage,
    reply: OutgoingMessage,
    signal?: AbortSignal,
    beforeSend?: () => void
  ): void | Promise<void>;
  /** Returns cached health information for authorized server status queries. */
  getStatus?(): MessagerStatus;
  /** Stable service and account identifiers, including accounts selected at startup. */
  getAccountScope?(): readonly [string, string | undefined];
  /** Capture the active delivery identity when a scheduled task becomes due. */
  getTaskMetadata?(): IncomingMessage['metadata'];
  /** Confirm the captured login before reading a scheduled task's conversation. */
  verifyTaskIdentity?(message: IncomingMessage, signal?: AbortSignal): Promise<void>;
  /** Latest incoming or outgoing message time in milliseconds, or null for an empty chat. */
  getLastMessageTime?(message: IncomingMessage, signal?: AbortSignal): Promise<number | null>;
  /** Restores a lazy video loader, fenced to its original signed-in identity. */
  restoreVideo?(source: VideoSource): IncomingVideo | undefined;
  /** Releases transport resources. Called when the server closes. */
  stop?(): void | Promise<void>;
}
