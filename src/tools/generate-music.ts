import type { ChatDefinition, MusicSpec } from '../config';
import { MAX_MUSIC_DURATION_SECONDS, MAX_TOOL_ARGUMENT_CHARS } from '../limit';
import { randomMediaSeed } from '../models/media-generation';
import { MusicModel, musicDurationSeconds } from '../models/music-client';
import { GeneratedMusicResult, stringArgument, Tool, toolArguments, ToolDefinition } from './interface';

export function enabledMusic(chat: ChatDefinition): MusicSpec | undefined {
  const tools = chat.messager.localTools;
  return !tools || tools.some(tool => (typeof tool === 'string' ? tool : tool.type) === 'music_generation')
    ? chat.music : undefined;
}

/** Let the replier correct missing vocal controls before submitting a music request. */
function sungLanguage(lyrics: string | undefined, value: unknown): string | undefined {
  if (!lyrics) {
    if (value !== undefined && value !== null) {
      throw new Error('Supply lyrics for singing, or set lyrics and vocalLanguage to null for an instrumental.');
    }
    return undefined;
  }
  if (typeof value === 'string' && value.length <= 32) {
    try {
      const { language } = new Intl.Locale(value.trim().replaceAll('_', '-'));
      if (language && language !== 'und' && /^[a-z]{2,3}$/.test(language)) {
        return language;
      }
    } catch {
      // Report the same actionable error for malformed and missing codes.
    }
  }
  throw new Error('Set vocalLanguage to the language of the supplied lyrics, e.g. zh, en or ja. Correct the arguments and try again.');
}

/** Each snapshot owns a single submission, shared across tool rounds and model retries. */
export class GenerateMusicTool implements Tool {
  public readonly definition: ToolDefinition;
  private attempted = false;

  public constructor(private readonly model: MusicModel, private readonly settings: MusicSpec) {
    const properties = {
      prompt: { type: 'string', description: 'Musical style, mood, instrumentation and vocal delivery. Include tempo and key when requested.' },
      lyrics: { type: ['string', 'null'], description: 'Original or supplied lyrics in the chosen vocal language. Use null for instrumental music.' },
      durationSeconds: { type: ['integer', 'null'], minimum: 10, maximum: MAX_MUSIC_DURATION_SECONDS,
        description: `Choose a duration that fits the piece, up to ${MAX_MUSIC_DURATION_SECONDS} seconds. Use a shorter duration for brief music such as a jingle. Null requests the full ${MAX_MUSIC_DURATION_SECONDS} seconds.` },
      vocalLanguage: { type: ['string', 'null'], description: 'Main sung language code, e.g. zh, en or ja. Required with lyrics. Use null only for instrumentals.' }
    };
    this.definition = {
      name: 'music_generation', type: 'function', strict: true,
      description: 'Create one original track from text using mlx-serve. No audio references or edits. The application delivers it automatically.',
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
    };
  }

  public forReply(): GenerateMusicTool {
    return new GenerateMusicTool(this.model, this.settings);
  }

  public async execute(args: unknown, signal?: AbortSignal): Promise<GeneratedMusicResult> {
    signal?.throwIfAborted();
    if (this.attempted) {
      throw new Error('A music request was already submitted for this reply.');
    }
    const fields = toolArguments(args, ['prompt', 'lyrics', 'durationSeconds', 'vocalLanguage']);
    const prompt = stringArgument(fields, 'prompt', MAX_TOOL_ARGUMENT_CHARS);
    const lyrics = fields.lyrics === null || fields.lyrics === undefined || fields.lyrics === ''
      ? undefined : stringArgument(fields, 'lyrics', MAX_TOOL_ARGUMENT_CHARS);
    const durationSeconds = musicDurationSeconds(fields.durationSeconds);
    const vocalLanguage = sungLanguage(lyrics, fields.vocalLanguage);
    this.attempted = true;
    try {
      const audio = await this.model.generateMusic({
        prompt, lyrics, durationSeconds, vocalLanguage, seed: this.settings.randomSeed ? randomMediaSeed() : undefined,
        audioConversionCmd: this.settings.audioConversionCmd
      }, signal);
      return new GeneratedMusicResult(audio);
    } catch (error) {
      signal?.throwIfAborted();
      // Keep local paths and converter diagnostics out of the model's tool history.
      console.warn(`[music_generation] ${this.settings.model} failed:`, error);
      throw new Error('Music generation failed. Do not retry in this reply.');
    }
  }
}
