import { createHash } from 'node:crypto';
import {
  MAX_VIDEO_DURATION_SECONDS, MAX_VIDEO_TRANSCRIPT_CHARS, MAX_VIDEO_TRANSCRIPT_SEGMENTS,
  VIDEO_TRANSCRIPT_CONTEXT_SECONDS, VIDEO_TRANSCRIPT_TOKENS
} from '../limit';
import { isRecord } from '../type-guards';
import { countTokens } from './tokens';

export type TranscriptTiming = 'segment' | 'chunk';
export interface VideoTranscriptSegment {
  startSeconds: number;
  endSeconds: number;
  text: string;
  timing: TranscriptTiming;
}

export interface VideoTranscript {
  status: 'ready' | 'disabled' | 'no_audio' | 'no_speech' | 'pending' | 'failed';
  durationSeconds?: number;
  segments: readonly VideoTranscriptSegment[];
}

export interface VideoTranscriptPage extends VideoTranscript {
  timing?: TranscriptTiming | 'mixed';
  requestedTimestampSeconds?: number;
  truncated: boolean;
  nextCursor: string | null;
}

/** Validates persisted data before it can become model text or influence pagination. */
export function validVideoTranscript(value: unknown): value is VideoTranscript {
  if (!isRecord(value) || !['ready', 'no_audio', 'no_speech'].includes(String(value.status)) ||
    typeof value.durationSeconds !== 'number' || !Number.isFinite(value.durationSeconds) ||
    value.durationSeconds <= 0 || value.durationSeconds > MAX_VIDEO_DURATION_SECONDS ||
    !Array.isArray(value.segments) || value.segments.length > MAX_VIDEO_TRANSCRIPT_SEGMENTS) {
    return false;
  }
  let characters = 0;
  let previous = -1;
  for (const segment of value.segments as unknown[]) {
    if (!isRecord(segment) || typeof segment.startSeconds !== 'number' || !Number.isFinite(segment.startSeconds) ||
      segment.startSeconds < 0 || segment.startSeconds < previous || typeof segment.endSeconds !== 'number' ||
      !Number.isFinite(segment.endSeconds) || segment.endSeconds < segment.startSeconds || segment.endSeconds > value.durationSeconds ||
      typeof segment.text !== 'string' || !segment.text.trim() || !['segment', 'chunk'].includes(String(segment.timing))) {
      return false;
    }
    characters += segment.text.length;
    previous = segment.startSeconds;
  }
  return characters <= MAX_VIDEO_TRANSCRIPT_CHARS && (value.status === 'ready' ? value.segments.length > 0 : value.segments.length === 0);
}

/** A cursor resumes within a segment without losing text, even when one segment exceeds the page budget. */
export function transcriptPage(
  transcript: VideoTranscript, videoId: string, cacheKey: string, timestampSeconds?: number, cursor?: string,
  tokenBudget = VIDEO_TRANSCRIPT_TOKENS
): VideoTranscriptPage {
  const segments = timestampSeconds === undefined ? transcript.segments : transcript.segments.filter((segment) =>
    segment.endSeconds >= timestampSeconds - VIDEO_TRANSCRIPT_CONTEXT_SECONDS &&
    segment.startSeconds <= timestampSeconds + VIDEO_TRANSCRIPT_CONTEXT_SECONDS);
  const digest = createHash('sha256').update(JSON.stringify([videoId, cacheKey, timestampSeconds ?? null, transcript])).digest('hex');
  let index = 0;
  let offset = 0;
  if (cursor !== undefined) {
    const match = /^([a-f0-9]{64}):([0-9]{1,5}):([0-9]{1,6})$/.exec(cursor);
    if (!match || match[1] !== digest) {
      throw new Error('Transcript cursor is invalid for this video, timestamp, or transcription version.');
    }
    index = Number(match[2]);
    offset = Number(match[3]);
    if (index >= segments.length || offset >= segments[index].text.length ||
      (offset > 0 && /[\uD800-\uDBFF]/.test(segments[index].text[offset - 1]))) {
      throw new Error('Transcript cursor is out of range.');
    }
  }
  const timings = new Set(transcript.segments.map((segment) => segment.timing));
  const page: VideoTranscriptPage = {
    status: transcript.status, durationSeconds: transcript.durationSeconds,
    segments: [], timing: timings.size > 1 ? 'mixed' : timings.values().next().value,
    requestedTimestampSeconds: timestampSeconds, truncated: false, nextCursor: null
  };
  const selected: VideoTranscriptSegment[] = [];
  page.segments = selected;
  for (; index < segments.length; index++) {
    const segment = segments[index];
    const text = segment.text.slice(offset);
    const candidate = { ...segment, text };
    // Reserve a continuation cursor while deciding how much source text fits.
    const fits = (value: VideoTranscriptSegment): boolean => countTokens(JSON.stringify({ ...page,
      segments: [...selected, value], truncated: true, nextCursor: `${digest}:99999:999999`
    })) <= tokenBudget;
    if (fits(candidate)) {
      selected.push(candidate);
      offset = 0;
      continue;
    }
    const characters = Array.from(text);
    let low = 0;
    let high = characters.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits({ ...segment, text: characters.slice(0, middle).join('') })) {
        low = middle;
      } else {
        high = middle - 1;
      }
    }
    if (low > 0) {
      const prefix = characters.slice(0, low).join('');
      selected.push({ ...segment, text: prefix });
      offset += prefix.length;
    } else if (selected.length === 0) {
      throw new Error('Transcript metadata exceeds the transcript input budget.');
    }
    page.truncated = true;
    page.nextCursor = `${digest}:${index}:${offset}`;
    break;
  }
  return page;
}
