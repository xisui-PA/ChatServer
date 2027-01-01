import path from 'node:path';
import { AudioFile } from '../messagers/interface';
import { convertMediaFile } from './media-conversion';

/** Convert input to WAV and verify the output before sending it to the provider. */
export async function convertAudio(
  audio: AudioFile,
  command: string,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<AudioFile> {
  const data = await convertMediaFile('Audio', audio, command, signal, timeoutMs);
  if (data.subarray(0, 4).toString('ascii') !== 'RIFF' || data.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new Error('audioConversionCmd must produce WAV data, not just rename the input.');
  }
  return { data, mimeType: 'audio/wav', filename: `${path.parse(audio.filename).name || 'voice'}.wav` };
}
