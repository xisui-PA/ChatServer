import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_MODEL_TIMEOUT_MS } from '../limit';
import { ImageFile } from '../messagers/interface';
import { CliError, hasFlag, optionalValue } from './cli-support';
import { checkOutput, loadTestModel, parseCommandOptions } from './command-support';
import { parseImageConversionCmd, parseImageSize, randomImageSeed } from './image-generation';
import { createImage } from './images-client';

const DEFAULT_DIMENSION = 2048;
const DEFAULT_PROMPT = 'A red ceramic teapot on a wooden table, against a plain white background.';
const DEFAULT_EDIT = 'Change the teapot to cobalt blue. Keep the shape, lighting, and background unchanged.';

function imageTestHelp(edit: boolean): string {
  return `Usage: chatserver-models test-image-${edit ? 'edit' : 'gen'} --provider <name> --name <name> [options]

${edit ? 'Generate a source image, then upload it to images/edits. Both calls may be billed.\nThe source is saved beside the output with -source before the extension.'
    : 'Generate one local test image through images/generations.'}
No chat message is sent. These requests do not use a messager quota.

Options:
  --provider <name>    Provider name from models.json (required)
  --name <name>        Model CLI alias from models.json (required)
  --width <pixels>     Requested image width (default: ${DEFAULT_DIMENSION})
  --length <pixels>    Requested image height (default: ${DEFAULT_DIMENSION})
  --random-seed        Send a fresh random seed for each request without a fixed seed
  --seed <integer>     Fixed generation seed (nonnegative, omitted by default)
${edit ? '  --edit-seed <integer> Fixed edit seed, independent of --seed\n' : ''}  --prompt <text>      Generation prompt (default: "${DEFAULT_PROMPT}")
${edit ? `  --edit-prompt <text> Edit instructions (default: "${DEFAULT_EDIT}")\n` : ''}  --output <path>      PNG or JPEG file (default: image-${edit ? 'edit' : 'gen'}-test.png)
                       The saved extension follows the final image format.
  --image-conversion-cmd <cmd>  Convert each image using {input} and {output}.
                       With conversion, use the provider's default format
                       and apply the 5 MiB limit to the converted image.
  --force              Overwrite existing files at the requested paths
  --timeout <ms>       Per-request timeout (default: provider setting or ${DEFAULT_MODEL_TIMEOUT_MS})
  --config_dir <dir>   Config folder
  -h, --help           Show this help
`;
}

function parseSeed(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new CliError(`${flag} must be a nonnegative safe integer.`);
  }
  return Number(value);
}

async function testImage(argv: string[], edit: boolean): Promise<void> {
  const cli = parseCommandOptions(argv, {
    valueFlags: { '--provider': 'provider', '--name': 'name', '--prompt': 'prompt', '--output': 'output',
      '--width': 'width', '--length': 'length', '--image-conversion-cmd': 'conversion',
      '--timeout': 'timeout', '--seed': 'seed', ...(edit ? { '--edit-prompt': 'editPrompt', '--edit-seed': 'editSeed' } : {}) },
    booleanFlags: { '--force': 'force', '--random-seed': 'randomSeed' }
  });
  if (hasFlag(cli, 'help')) {
    console.log(imageTestHelp(edit));
    return;
  }
  const prompt = optionalValue(cli, 'prompt') ?? DEFAULT_PROMPT;
  const editPrompt = optionalValue(cli, 'editPrompt') ?? DEFAULT_EDIT;
  if (cli.positionals.length || !prompt.trim() || !editPrompt.trim()) {
    throw new CliError('Supply nonempty prompts using the named prompt options.');
  }
  // Validate both stages before the first billable request.
  const generationSeed = parseSeed(optionalValue(cli, 'seed'), '--seed');
  const editSeed = parseSeed(optionalValue(cli, 'editSeed'), '--edit-seed');
  const width = optionalValue(cli, 'width') ?? DEFAULT_DIMENSION;
  const height = optionalValue(cli, 'length') ?? DEFAULT_DIMENSION;
  const size = `${width}x${height}`;
  try {
    parseImageSize(size);
  } catch {
    throw new CliError('--width and --length must each be an integer from 1 to 16384 pixels.');
  }
  let imageConversionCmd: string | undefined;
  try {
    imageConversionCmd = parseImageConversionCmd(optionalValue(cli, 'conversion'));
  } catch {
    throw new CliError('--image-conversion-cmd must contain {input} and {output}.');
  }
  const output = path.resolve(optionalValue(cli, 'output') ?? (edit ? 'image-edit-test.png' : 'image-gen-test.png'));
  const ext = path.extname(output);
  if (!/^\.(png|jpe?g)$/i.test(ext)) {
    throw new CliError('--output must end in .png, .jpg or .jpeg.');
  }
  const format = ext.toLowerCase() === '.png' ? 'png' : 'jpeg';
  const source = edit ? `${output.slice(0, -ext.length)}-source${ext}` : output;
  const force = hasFlag(cli, 'force');
  await checkOutput(output, force);
  if (edit) {
    await checkOutput(source, force);
  }
  const { provider, model, endpoint } = await loadTestModel(cli);
  const request = async (file: string, prompt: string, references: ImageFile[]): Promise<ImageFile> => {
    const fixedSeed = references.length ? editSeed : generationSeed;
    const seed = fixedSeed ?? (hasFlag(cli, 'randomSeed') ? randomImageSeed() : undefined);
    console.error(`Testing image ${references.length ? 'editing' : 'generation'} with ${model.name} (${model.id}) via ${provider.provider}` +
      (seed === undefined ? '...' : ` seed=${seed}...`));
    const started = performance.now();
    let image: ImageFile;
    try {
      image = await createImage({
        ...endpoint, prompt, references, seed, format: imageConversionCmd ? undefined : format, imageConversionCmd, size, sizeLimit: size
      });
    } catch (error) {
      console.error(`[models] Image request failed after ${Math.round(performance.now() - started)} ms (configured timeout ${endpoint.timeoutMs} ms).`);
      throw error;
    }
    const destination = image.mimeType === `image/${format}` ? file : file.slice(0, -ext.length) + path.extname(image.filename);
    // A provider-selected extension can point to an unrelated file, even with --force.
    await fs.writeFile(destination, image.data, { flag: force && destination === file ? 'w' : 'wx', mode: 0o600 });
    console.log(`Saved image to ${destination} (${image.data.byteLength} bytes).`);
    return image;
  };

  const generated = await request(source, prompt, []);
  if (edit) {
    await request(output, editPrompt, [generated]);
  }
}

export function runTestImageGen(argv: string[]): Promise<void> {
  return testImage(argv, false);
}

export function runTestImageEdit(argv: string[]): Promise<void> {
  return testImage(argv, true);
}
