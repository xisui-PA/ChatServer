import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config';
import { MAX_MUSIC_DURATION_SECONDS } from '../limit';
import { CliError, hasFlag, optionalValue } from './cli-support';
import { checkOutput, loadTestModel, parseCommandOptions } from './command-support';
import { randomMediaSeed } from './media-generation';
import { createMusic, musicDurationSeconds } from './music-client';
import { parseWav } from './voice-synthesizer';

export const TEST_MUSIC_HELP = `Usage: chatserver-models test-music --provider <name> --name <name> [options]

Generate a WAV track with mlx-serve via POST /v1/audio/music-generations.

  --provider <name>             Provider in models.json
  --name <name>                 Configured model alias
  --prompt <text>               Musical style, mood and instrumentation
  --lyrics <text>               Lyrics for vocals (required by some models)
  --duration-seconds <seconds>  Duration from 10 to ${MAX_MUSIC_DURATION_SECONDS} (default ${MAX_MUSIC_DURATION_SECONDS})
  --vocal-language <code>       Vocal language, e.g. en or zh
  --output <file.wav>           Destination (default music-test.wav)
  --seed <integer>              Fixed nonnegative seed
  --random-seed                 Generate a fresh seed
  --audio-conversion-cmd <cmd>  Override music.audioConversionCmd using {input} and {output}
  --no-audio-conversion         Save the original WAV without running a converter
  --force                       Allow overwriting an existing output file
  --timeout <ms>                Provider request deadline
  --config_dir <dir>            Config folder
  -h, --help                    Show this help

By default, runs the trusted music.audioConversionCmd from config.json for the
selected provider and model ID. If matching chats disagree, choose a flag above.
`;

async function configuredConversion(configDir: string, reference: string): Promise<string | undefined> {
  if (!existsSync(path.join(configDir, 'config.json'))) {
    return undefined;
  }
  const { values } = await loadConfig(configDir);
  const commands = new Set(values.chats
    .filter(chat => chat.music?.model === reference)
    .map(chat => chat.music?.audioConversionCmd));
  if (commands.size > 1) {
    throw new CliError(`Chats using ${reference} have different music.audioConversionCmd settings. ` +
      'Specify --audio-conversion-cmd or --no-audio-conversion.');
  }
  return commands.values().next().value;
}

/** Test one generation without sending to a chat. */
export async function runTestMusic(argv: string[]): Promise<void> {
  const cli = parseCommandOptions(argv, {
    valueFlags: { '--provider': 'provider', '--name': 'name', '--prompt': 'prompt', '--output': 'output',
      '--audio-conversion-cmd': 'conversion', '--lyrics': 'lyrics',
      '--duration-seconds': 'duration', '--vocal-language': 'language',
      '--seed': 'seed', '--timeout': 'timeout' },
    booleanFlags: { '--force': 'force', '--random-seed': 'randomSeed', '--no-audio-conversion': 'noConversion' }
  });
  if (hasFlag(cli, 'help')) {
    console.log(TEST_MUSIC_HELP);
    return;
  }
  if (cli.positionals.length) {
    throw new CliError('mlx-serve music generation does not accept audio references.');
  }
  const duration = optionalValue(cli, 'duration');
  const durationSeconds = musicDurationSeconds(duration === undefined ? undefined : Number(duration));
  const lyrics = optionalValue(cli, 'lyrics');
  const vocalLanguage = optionalValue(cli, 'language');
  const fixed = optionalValue(cli, 'seed');
  const random = hasFlag(cli, 'randomSeed');
  if (fixed !== undefined && (random || !/^\d+$/.test(fixed) || !Number.isSafeInteger(Number(fixed)))) {
    throw new CliError('Choose either --seed with a nonnegative safe integer or --random-seed.');
  }
  const seed = fixed !== undefined ? Number(fixed) : random ? randomMediaSeed() : undefined;
  const override = optionalValue(cli, 'conversion');
  const skip = hasFlag(cli, 'noConversion');
  if (override !== undefined && skip) {
    throw new CliError('Choose either --audio-conversion-cmd or --no-audio-conversion.');
  }
  if (override !== undefined && (!override.includes('{input}') || !override.includes('{output}'))) {
    throw new CliError('--audio-conversion-cmd must contain {input} and {output}.');
  }
  const output = path.resolve(optionalValue(cli, 'output') ?? 'music-test.wav');
  if (path.extname(output).toLowerCase() !== '.wav') {
    throw new CliError('--output must end in .wav.');
  }
  const force = hasFlag(cli, 'force');
  await checkOutput(output, force);
  const prompt = optionalValue(cli, 'prompt') ?? 'Warm acoustic guitar and gentle percussion, relaxed mood';
  if (!prompt.trim()) {
    throw new CliError('--prompt must be nonempty.');
  }
  const { configDir, endpoint, provider, model } = await loadTestModel(cli);
  const reference = `${provider.provider}/${model.id}`;
  const audioConversionCmd = skip ? undefined : override ?? await configuredConversion(configDir, reference);
  const conversion = override ? '--audio-conversion-cmd' : audioConversionCmd ? 'config.json' : 'off';
  console.error(`Testing music with ${reference} via mlx-serve, conversion=${conversion}` +
    (seed === undefined ? '' : `, seed=${seed}`));
  const audio = await createMusic({ ...endpoint, prompt, lyrics, durationSeconds, vocalLanguage, seed, audioConversionCmd });
  await fs.writeFile(output, audio.data, { flag: force ? 'w' : 'wx', mode: 0o600 });
  const { sampleRate, channels, bits, encoding } = parseWav(audio, 'Music tester');
  console.log(`Saved music to ${output} (${sampleRate} Hz, ${channels === 1 ? 'mono' : channels + ' channels'}, ` +
    `${bits}-bit ${encoding === 1 ? 'PCM' : 'float'}, ${audio.data.byteLength} bytes).`);
}
