import { IncomingMessage } from '../messagers/interface';
import { VIDEO_TRANSCRIPT_TOKENS } from '../limit';
import { resolveVideoSource } from './video-input';
import { validateVideoTimestamp } from './video-frames';
import { transcriptPage, VideoTranscript, VideoTranscriptPage } from './video-transcript';

const transcripts = new WeakMap<IncomingMessage, Map<string, Promise<VideoTranscript>>>();

/** Cached transcription remains text data associated with its original video and source message. */
export async function readVideoTranscript(
  message: IncomingMessage, videoId: string, signal?: AbortSignal, timestampSeconds?: number, cursor?: string,
  tokenBudget = VIDEO_TRANSCRIPT_TOKENS
): Promise<VideoTranscriptPage> {
  signal?.throwIfAborted();
  if (timestampSeconds !== undefined) {
    validateVideoTimestamp(timestampSeconds);
  }
  const service = message.videoTranscription;
  if (!service) {
    if (cursor !== undefined) {
      throw new Error('Transcript continuation is unavailable because STT is disabled.');
    }
    return transcriptPage({ status: 'disabled', segments: [] }, videoId, '', timestampSeconds, undefined, tokenBudget);
  }
  let work = transcripts.get(message);
  if (!work) {
    work = new Map();
    transcripts.set(message, work);
  }
  let pending = work.get(videoId);
  if (!pending) {
    pending = (async () => {
      const source = await resolveVideoSource(message, videoId);
      if (!source?.source.video) {
        return { status: 'failed', segments: [] } as VideoTranscript;
      }
      try {
        const cached = await message.videoAccess?.getTranscript(videoId, service.cacheKey);
        if (cached) {
          return cached;
        }
      } catch (error) {
        console.warn(`[video-stt] unable to read cached transcript for ${videoId}:`, error);
      }
      const result = await service.transcribe(source.source.video, signal);
      signal?.throwIfAborted();
      if (['ready', 'no_audio', 'no_speech'].includes(result.status)) {
        try {
          await message.videoAccess?.saveTranscript(videoId, service.cacheKey, result);
        } catch (error) {
          console.warn(`[video-stt] unable to cache transcript for ${videoId}:`, error);
        }
      }
      return result;
    })();
    work.set(videoId, pending);
  }
  let result: VideoTranscript;
  try {
    result = await pending;
    if (result.status === 'failed' || result.status === 'pending') {
      work.delete(videoId);
    }
  } catch (error) {
    work.delete(videoId);
    throw error;
  }
  if (timestampSeconds !== undefined && result.durationSeconds !== undefined) {
    validateVideoTimestamp(timestampSeconds, result.durationSeconds);
  }
  return transcriptPage(result, videoId, service.cacheKey, timestampSeconds, cursor, tokenBudget);
}
