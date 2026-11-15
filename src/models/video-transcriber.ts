import { createHash } from 'node:crypto';
import { MAX_VIDEO_TRANSCRIPT_CHARS, MAX_VIDEO_TRANSCRIPT_SEGMENTS, VIDEO_AUDIO_CHUNK_SECONDS } from '../limit';
import { IncomingVideo } from '../messagers/interface';
import { TranscriptionModel } from './transcriptions-client';
import { convertAudio } from './audio-conversion';
import { extractVideoAudio } from './video-audio';
import { VideoTranscript, VideoTranscriptSegment } from './video-transcript';

export interface VideoTranscriptionAccess {
  readonly cacheKey: string;
  transcribe(video: IncomingVideo, signal?: AbortSignal): Promise<VideoTranscript>;
}

/** Uses the pipeline's STT model without making transcription a prerequisite for visual inspection. */
export class VideoTranscriber implements VideoTranscriptionAccess {
  public readonly cacheKey: string;
  private readonly work = new WeakMap<IncomingVideo, Promise<VideoTranscript>>();

  public constructor(private readonly model: TranscriptionModel, modelReference: string, private readonly audioConversionCmd?: string) {
    this.cacheKey = createHash('sha256').update(JSON.stringify({ version: 1, modelReference, audioConversionCmd,
      chunkSeconds: VIDEO_AUDIO_CHUNK_SECONDS, sampleRate: 16000, channels: 1 })).digest('hex');
  }

  public async transcribe(video: IncomingVideo, signal?: AbortSignal): Promise<VideoTranscript> {
    signal?.throwIfAborted();
    let work = this.work.get(video);
    if (!work) {
      work = this.run(video, signal);
      this.work.set(video, work);
    }
    try {
      const result = await work;
      if (result.status === 'failed' || result.status === 'pending') {
        this.work.delete(video);
      }
      return result;
    } catch (error) {
      this.work.delete(video);
      throw error;
    }
  }

  private async run(video: IncomingVideo, signal?: AbortSignal): Promise<VideoTranscript> {
    try {
      const loaded = await video.load(signal);
      signal?.throwIfAborted();
      if (loaded.status === 'pending') {
        return { status: 'pending', segments: [] };
      }
      if (loaded.status === 'unavailable') {
        return { status: 'failed', segments: [] };
      }
      const segments: VideoTranscriptSegment[] = [];
      let durationSeconds = 0;
      let characters = 0;
      for await (const chunk of extractVideoAudio(loaded.video, signal)) {
        durationSeconds = chunk.durationSeconds;
        if (!chunk.audio) {
          return { status: chunk.emptyAudio ? 'no_speech' : 'no_audio', durationSeconds, segments: [] };
        }
        const audio = this.audioConversionCmd === undefined ? chunk.audio : await convertAudio(chunk.audio, this.audioConversionCmd, signal);
        const result = this.model.transcribeDetailed ? await this.model.transcribeDetailed(audio, signal) :
          { text: await this.model.transcribe(audio, signal) };
        signal?.throwIfAborted();
        const timed = result.segments?.filter((segment) => segment.text.trim());
        if (timed && timed.length > 0) {
          for (const segment of timed) {
            const endSeconds = chunk.startSeconds + segment.end;
            if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 ||
              segment.end < segment.start || endSeconds > chunk.endSeconds ||
              (segments.length > 0 && chunk.startSeconds + segment.start < segments[segments.length - 1].startSeconds)) {
              throw new Error('STT returned invalid audio segment timing.');
            }
            segments.push({ startSeconds: chunk.startSeconds + segment.start, endSeconds, text: segment.text.trim(), timing: 'segment' });
            characters += segment.text.trim().length;
          }
        } else if (result.text.trim()) {
          const text = result.text.trim();
          segments.push({ startSeconds: chunk.startSeconds, endSeconds: chunk.endSeconds, text, timing: 'chunk' });
          characters += text.length;
        }
        if (characters > MAX_VIDEO_TRANSCRIPT_CHARS || segments.length > MAX_VIDEO_TRANSCRIPT_SEGMENTS) {
          throw new Error('Video transcript exceeds the retained text limit.');
        }
      }
      return { status: segments.length > 0 ? 'ready' : 'no_speech', durationSeconds, segments };
    } catch (error) {
      signal?.throwIfAborted();
      console.warn(`[video-stt] ${video.id} failed:`, error);
      return { status: 'failed', segments: [] };
    }
  }
}
