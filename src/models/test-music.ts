import { promises as fs } from 'node:fs';
import path from 'node:path';
import { MAX_MUSIC_DURATION_SECONDS } from '../limit';
import { CliError, hasFlag, optionalValue } from './cli-support';
import { checkOutput, loadTestModel, parseCommandOptions } from './command-support';
import { randomMediaSeed } from './media-generation';
import { createMusic, musicDurationSeconds } from './music-client';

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
  --audio-conversion-cmd <cmd>  Convert the result using {input} and {output}
  --force                       Allow overwriting an existing output file
  --timeout <ms>                Provider request deadline
  --config_dir <dir>            Config folder
  -h, --help                    Show this help
`;

/** Test one generation without sending to a chat. */
export async function runTestMusic(argv: string[]): Promise<void> {
  const cli = parseCommandOptions(argv, {
    valueFlags: { '--provider': 'provider', '--name': 'name', '--prompt': 'prompt', '--output': 'output',
      '--audio-conversion-cmd': 'conversion', '--lyrics': 'lyrics',
      '--duration-seconds': 'duration', '--vocal-language': 'language',
      '--seed': 'seed', '--timeout': 'timeout' },
    booleanFlags: { '--force': 'force', '--random-seed': 'randomSeed' }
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
  const audioConversionCmd = optionalValue(cli, 'conversion');
  if (audioConversionCmd !== undefined && (!audioConversionCmd.includes('{input}') || !audioConversionCmd.includes('{output}'))) {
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
  const { endpoint, provider, model } = await loadTestModel(cli);
  console.error(`Testing music with ${provider.provider}/${model.id} via mlx-serve` +
    (seed === undefined ? '' : `, seed=${seed}`));
  const audio = await createMusic({ ...endpoint, prompt, lyrics, durationSeconds, vocalLanguage, seed, audioConversionCmd });
  await fs.writeFile(output, audio.data, { flag: force ? 'w' : 'wx', mode: 0o600 });
  console.log(`Saved music to ${output} (${audio.data.byteLength} bytes).`);
}
