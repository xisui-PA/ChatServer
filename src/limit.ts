// Keep matching config schema defaults and bounds in sync when changing them here.

// Model input and conversation snapshots.
/**
 * Low mode baseline. See context-limits.ts for startup presets:
 * - Recent-message JSON: CONVERSATION_TEXT_TOKENS - CONVERSATION_METADATA_TOKENS
 *   = 8,000 - 1,500 = 6,500 tokens; the snapshot including metadata gets 8,000.
 * - Combined text allowance: CONVERSATION_TEXT_TOKENS + MESSAGER_CONTEXT_TOKENS
 *   + DEFAULT_MEMORY_TOKEN_LIMIT = 8,000 + 2,000 + 1,000 = 11,000 tokens.
 * Metadata is already included in CONVERSATION_TEXT_TOKENS; do not add it again.
 * Actual memory uses messager.memoryTokenLimit; context and memory may be absent.
 * Video transcript text has a separate 2,000-token allowance per initial input.
 * These sums exclude video transcripts, instructions, tool definitions/results, image estimates, and
 * wrapping serialization overhead. The complete input must fit MODEL_INPUT_TOKENS
 * or the lower configured limit, checked separately for each model request.
 */
/** Text budget for the recent-message snapshot and its metadata. */
export const CONVERSATION_TEXT_TOKENS = 8_000;
/** Snapshot tokens reserved for metadata rather than message text. */
export const CONVERSATION_METADATA_TOKENS = 1_500;
/** Maximum recent source messages retained per conversation. */
export const MAX_MESSAGES_PER_SNAPSHOT = 30;
/** Maximum text tokens retained from one source message. */
export const MESSAGE_TEXT_TOKENS = 2_000;
/** Fallback text budget when the last snapshot message is still too large. */
export const MIN_MESSAGE_TEXT_TOKENS = 500;
/** Maximum tokens for a sender or channel identifier in model input. */
export const CONVERSATION_ID_TOKENS = 100;
/** Maximum tokens for one sender display name in conversational context. */
export const SENDER_NAME_TOKENS = 100;
/** Separate token budget for the optional messager context file. */
export const MESSAGER_CONTEXT_TOKENS = 2_000;
/** Shared request ceiling, leaving 200k beyond xhigh's 800k combined text allowance. */
export const MODEL_INPUT_TOKENS = 1_000_000;
/** Baseline allowance for instructions, tool definitions and JSON wrapping when sizing memory. */
export const MODEL_REQUEST_OVERHEAD_TOKENS = 4_096;
/** Maximum retained tokens from one tool result. */
export const TOOL_RESULT_TOKENS = 8_000;
/** Estimated input tokens reserved per image, independent of provider billing. */
export const IMAGE_TOKEN_RESERVE = 2_048;
/** Tokens reserved for the truncation marker when bounding text. */
export const TRUNCATION_MARKER_TOKENS = 8;

// Public replies and persistent conversation memory.
/** Prompt target for a complete, concise public reply. */
export const SOFT_REPLY_TOKEN_LIMIT = 150;
/** Hard token cap applied to outgoing reply text. */
export const HARD_REPLY_TOKEN_LIMIT = 200;
/** Default per-conversation budget for memory notes and confirmed replies. */
export const DEFAULT_MEMORY_TOKEN_LIMIT = 1_000;
/** Smallest configurable memory budget, allowing room for entry metadata. */
export const MIN_MEMORY_TOKEN_LIMIT = 100;
/** Largest configurable memory budget and memory input allowance. */
export const MAX_MEMORY_TOKEN_LIMIT = 760_000;
/** Memory lifetime measured from the earliest original source. */
export const MEMORY_RETENTION_MS = 3 * 24 * 60 * 60 * 1_000;
/** Interval between cleanup passes over inactive memory files. */
export const MEMORY_CLEANUP_INTERVAL_MS = 60 * 60 * 1_000;
/** Minimum delay after a failed summary before retrying that conversation. */
export const MEMORY_COMPACTION_RETRY_MS = 60_000;
/** Keep the original 256 KiB per 16,000 tokens of space for serialized memory. */
export const MAX_MEMORY_FILE_BYTES = Math.round(MAX_MEMORY_TOKEN_LIMIT * (256 * 1_024 / 16_000) / 1_000) * 1_000;
/** Maximum retained text tokens in a single memory note. */
export const MEMORY_NOTE_TOKENS = 300;
/** Maximum characters accepted in a model-proposed memory note. */
export const MAX_MEMORY_NOTE_CHARS = 4_000;
/** Maximum new or replacement memory notes proposed per turn. */
export const MAX_MEMORY_NOTES_PER_UPDATE = 20;
/** Maximum existing note IDs the model may forget per turn. */
export const MAX_MEMORY_FORGET_IDS = 50;
/** Maximum supporting source IDs per proposed memory note. */
export const MAX_MEMORY_SOURCE_IDS = 64;
/** Maximum characters in memory, source, and cached image IDs; accommodates encoded WeChat IDs. */
export const MAX_MEMORY_ID_CHARS = 1_024;

// Images, video frames, voice input, and local media conversion.
/** Maximum generated image dimensions in pixels, selected at startup. */
export const DEFAULT_IMAGE_SIZE = {
  low: { width: 1920, height: 1088 },
  high: { width: 2560, height: 1440 },
  xhigh: { width: 3840, height: 2160 }
} as const;
/** Weekly image generation allowance shared by a messager's conversations. */
export const DEFAULT_WEEKLY_IMAGE_GEN_LIMIT = 70;
/** Maximum decoded bytes in one received image. */
export const MAX_IMAGE_BYTES = 5 * 1_024 * 1_024;
/** Bound PNG inflation even when custom dimensions allow very large rasters. */
export const MAX_PNG_SCANLINE_BYTES = 128 * 1_024 * 1_024;
/** Maximum base64 characters encoding an allowed image. */
export const MAX_ENCODED_IMAGE_BYTES = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
/** Shared byte cap for a video playback copy, audio recording, or converted audio file. */
export const MAX_MEDIA_BYTES = 25 * 1_024 * 1_024;
/** Upper bound on both requested and delivered music duration. */
export const MAX_MUSIC_DURATION_SECONDS = 60;
/** Maximum base64 characters encoding allowed audio/video media. */
export const MAX_ENCODED_MEDIA_BYTES = 4 * Math.ceil(MAX_MEDIA_BYTES / 3);
/** Maximum images attached to a single model snapshot. */
export const MAX_IMAGES_PER_SNAPSHOT = 4;
/** Positive integer sampling rate; partial minutes receive at least one frame. */
export const MAX_VIDEO_FRAMES_PER_MINUTE = 4;
/** Maximum video duration accepted for local frame extraction. */
export const MAX_VIDEO_DURATION_SECONDS = 30 * 60;
/** Maximum decoded input frame area, checked before running the video decoder. */
export const MAX_VIDEO_PIXELS = 16_777_216;
/** Maximum longest edge of an extracted video frame. */
export const MAX_VIDEO_FRAME_DIMENSION = 1_024;
/** Maximum combined encoded image bytes produced from one video. */
export const MAX_VIDEO_FRAME_BYTES = 20 * 1_024 * 1_024;
/** Shared deadline for probing and extracting all frames from a video. */
export const VIDEO_PROCESSING_TIMEOUT_MS = 60_000;
/** Maximum retained video references per conversation; oldest sources are evicted first. */
export const MAX_CACHED_VIDEOS_PER_CONVERSATION = 30;
/** Maximum combined playback and transcript bytes cached per conversation. */
export const MAX_VIDEO_CACHE_BYTES = 256 * 1_024 * 1_024;
/** Maximum JSON bytes in a conversation's video reference manifest. */
export const MAX_VIDEO_CACHE_FILE_BYTES = 256 * 1_024;
/** Prompt allowance for older video source labels, excluding playback bytes. */
export const CACHED_VIDEO_REFERENCE_TOKENS = 1_000;
/** Maximum persisted images per conversation; oldest images are evicted first. */
export const MAX_CACHED_IMAGES_PER_CONVERSATION = 30;
/** Maximum bytes in a conversation's image map, separate from its text memory. */
export const MAX_IMAGE_CACHE_FILE_BYTES = 64 * 1_024 * 1_024;
/** Prompt allowance for references to older cached images, excluding image bytes. */
export const CACHED_IMAGE_REFERENCE_TOKENS = 1_000;
/** Maximum download attempts per image or voice source. */
export const MAX_MEDIA_ATTEMPTS = 3;
/** Extra JSON response bytes allowed around base64 media. */
export const MEDIA_RESPONSE_OVERHEAD_BYTES = 64 * 1_024;
/** Maximum characters accepted from a speech-to-text model. */
export const MAX_TRANSCRIPT_CHARS = 32_000;
/** Maximum retained video transcript text, across all audio chunks. */
export const MAX_VIDEO_TRANSCRIPT_CHARS = 256_000;
/** Maximum retained timing segments across all video audio chunks. */
export const MAX_VIDEO_TRANSCRIPT_SEGMENTS = 4_000;
/** Maximum JSON bytes in one persisted video transcript. */
export const MAX_VIDEO_TRANSCRIPT_FILE_BYTES = 1_024 * 1_024;
/** Maximum transcript tokens delivered in one initial input or tool response. */
export const VIDEO_TRANSCRIPT_TOKENS = 2_000;
/** Audio chunk duration for bounded, sequential video STT requests. */
export const VIDEO_AUDIO_CHUNK_SECONDS = 60;
/** Audio context returned on either side of a requested video timestamp. */
export const VIDEO_TRANSCRIPT_CONTEXT_SECONDS = 15;
/** Default deadline for a local audio conversion command. */
export const AUDIO_CONVERSION_TIMEOUT_MS = 30_000;
/** Maximum stderr characters retained from an audio converter. */
export const AUDIO_CONVERSION_STDERR_CHARS = 8_192;
/** Maximum retries when deleting audio conversion temporary files. */
export const AUDIO_CLEANUP_RETRIES = 3;
/** Delay between retries deleting conversion temporary files. */
export const AUDIO_CLEANUP_RETRY_DELAY_MS = 100;
/** Minimum independently sampled silence before and after a synthesized reply. */
export const MIN_VOICE_PADDING_MS = 500;
/** Inclusive maximum independently sampled silence at each end of a voice reply. */
export const MAX_VOICE_PADDING_MS = 2_000;
/** Maximum characters submitted to a speech synthesis endpoint. */
export const MAX_TTS_INPUT_CHARS = 4_096;
/** Maximum wait for one WeChat text send or media job to confirm delivery. */
export const WECHAT_SEND_TIMEOUT_MS = 180_000;
/** Deadline for a best-effort send or job cancellation after failure or shutdown. */
export const WECHAT_SEND_CANCEL_TIMEOUT_MS = 5_000;

// Model requests, pacing, and transport defaults.
/** Maximum configured timeout or timer delay: one hour. */
export const MAX_TIMER_MS = 60 * 60 * 1_000;
/** Default provider deadline for generation and transcription requests. */
export const DEFAULT_MODEL_TIMEOUT_MS = 300_000;
/** Retries after the initial attempt of a complete model generation. */
export const MAX_MODEL_RETRIES = 3;
/** Delay between complete model-generation retries. */
export const MODEL_RETRY_DELAY_MS = 10_000;
/** Maximum calls per tool category and local tool-producing rounds per generation attempt. */
export const MAX_MODEL_TOOL_CALLS = 8;
/** Maximum wait for model discovery in guided setup. */
export const MODEL_DISCOVERY_TIMEOUT_MS = 10_000;
/** Maximum choices printed when guided setup also accepts a custom value. */
export const MAX_SETUP_CHOICES = 30;
/** Minimum random delay before a reply slot becomes available. */
export const MIN_REPLY_DELAY_MS = 30_000;
/** Inclusive maximum random delay before a reply slot becomes available. */
export const MAX_REPLY_DELAY_MS = 120_000;
/** Commands run independently of normal reply pacing. Only summaries have a cooldown. */
export const COMMAND_DELAY_MS = 5_000;
export const SUMMARY_COOLDOWN_MS = 10 * 60_000;
/** Per-cache bound for command sends, matched native message IDs and late failure watches. */
export const MAX_COMMAND_ECHOES = 2_000;
/** Tolerance between daemon message creation time and the local delivery interval. */
export const COMMAND_ECHO_CLOCK_SKEW_MS = 10 * 60_000;
/** Maximum deferred conversation retries for pending media. */
export const MAX_PENDING_MEDIA_RETRIES = 2;
/** Initial delay for pending-media retries; doubles on each retry. */
export const PENDING_MEDIA_RETRY_DELAY_MS = 30_000;
/** Default base delay before reconnecting an interrupted WeChat event stream. */
export const WECHAT_RECONNECT_INTERVAL_MS = 60_000;
/** Default deadline for each WeChat REST request and SSE connect/idle wait. */
export const WECHAT_REQUEST_TIMEOUT_MS = 30_000;
/** Maximum wait for a WeChat stream reader to acknowledge cancellation. */
export const WECHAT_READER_CANCEL_TIMEOUT_MS = 100;
/** Maximum exponent used by WeChat event-stream reconnect backoff. */
export const WECHAT_MAX_BACKOFF_EXPONENT = 6;
/** Maximum cached WeChat contact and group-member display names. */
export const WECHAT_NAME_CACHE_SIZE = 1_000;
/** Lifetime of a successfully resolved WeChat display name. */
export const WECHAT_NAME_TTL_MS = 10 * 60_000;
/** Lifetime of a failed or empty WeChat display-name lookup. */
export const WECHAT_NAME_MISS_TTL_MS = 60_000;
/** Largest signed 64-bit event cursor accepted from the WeChat daemon. */
export const WECHAT_MAX_EVENT_CURSOR = 9_223_372_036_854_775_807n;
/** Maximum characters buffered for one unterminated SSE line. */
export const MAX_SSE_LINE_CHARS = 1_048_576;
/** Maximum characters accepted in one SSE data payload. */
export const MAX_SSE_FRAME_CHARS = 1_048_576;
/** Maximum bytes read from a rejected SSE response body. */
export const MAX_SSE_ERROR_BYTES = 16_384;
/** Recent live message IDs retained for replay deduplication; cursors are the primary guard. */
export const WECHAT_RECENT_MESSAGE_LIMIT = 2_000;
/** Default interval between ignore-file reload checks; zero disables caching. */
export const IGNORE_FILE_RELOAD_INTERVAL_MS = 1_000;

// Tool execution and web content.
/** Maximum characters in one serialized tool argument object. */
export const MAX_TOOL_ARGUMENT_CHARS = 16_384;
/** Maximum characters in one serialized tool execution result. */
export const MAX_TOOL_OUTPUT_CHARS = 32_768;
/** Maximum transferred bytes in a downloaded web page. */
export const MAX_WEB_DOWNLOAD_BYTES = 1_048_576;
/** Maximum decoded bytes in a web page after decompression. */
export const MAX_WEB_DECODED_BYTES = 1_048_576;
/** Shared deadline for a web download and all its redirects. */
export const WEB_REQUEST_TIMEOUT_MS = 15_000;
/** Maximum redirects followed while reading a public web page. */
export const MAX_WEB_REDIRECTS = 5;
/** Maximum characters in a URL accepted by read_url. */
export const MAX_READ_URL_CHARS = 2_048;
/** Maximum readable characters extracted from one web page. */
export const MAX_WEB_TEXT_CHARS = 20_000;
/** Maximum HTML nodes visited during traversal or text extraction. */
export const MAX_HTML_NODES = 100_000;
/** Maximum characters retained in a web page title. */
export const MAX_WEB_TITLE_CHARS = 500;
/** Maximum results returned by the built-in web search provider. */
export const MAX_SEARCH_RESULTS = 5;
/** Maximum characters accepted in a web search query. */
export const MAX_SEARCH_QUERY_CHARS = 500;
/** Maximum characters retained in one search-result snippet. */
export const MAX_SEARCH_SNIPPET_CHARS = 1_000;
/** Maximum characters retained in one search-result title. */
export const MAX_SEARCH_TITLE_CHARS = 300;
/** Maximum characters accepted in a calculator expression. */
export const MAX_CALCULATE_EXPRESSION_CHARS = 1_000;
/** Maximum arithmetic grammar tokens accepted by the calculator. */
export const MAX_CALCULATE_TOKENS = 256;
/** Maximum arguments accepted by the calculator's min/max functions. */
export const MAX_CALCULATE_ARGUMENTS = 16;
/** Maximum characters accepted in a current_time timezone name. */
export const MAX_TIMEZONE_CHARS = 100;
