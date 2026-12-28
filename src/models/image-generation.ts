import { randomInt } from 'node:crypto';
import { crc32, inflateSync } from 'node:zlib';
import type { ImageGenSpec } from '../config';
import { DEFAULT_TOKEN_USAGE_MODE, TokenUsageMode } from '../context-limits';
import { DEFAULT_IMAGE_SIZE, MAX_PNG_SCANLINE_BYTES } from '../limit';
import { ImageGenerationQuota, ImageGenerationReservation } from './image-generation-quota';
export type { ImageGenerationReservation } from './image-generation-quota';
import { ImageFile } from '../messagers/interface';
import { decodeImage } from '../messagers/images';
import { ApiToolDefinition, ApiToolSpec, LocalToolSpec } from '../tools/interface';
import { parseApiTools } from '../tools/api';
import type { ResponseItem } from './responses-client';
import { isNumber, isRecord, isString } from '../type-guards';

/** Validates a numeric width or height limit in pixels. */
export function parseImageDimension(value: unknown): number {
  if (!isNumber(value) || !Number.isInteger(value) || value < 1 || value > 16384) {
    throw new Error('Image dimension must be an integer between 1 and 16384.');
  }
  return value;
}

/** Validates a concrete dimension limit; provider-specific supported sizes are checked remotely. */
export function parseImageSize(value: unknown): { width: number; height: number } {
  if (!isString(value) || !/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(value)) {
    throw new Error('Expected WIDTHxHEIGHT.');
  }
  const [width, height] = value.split('x').map(Number);
  if (width > 16384 || height > 16384) {
    throw new Error('Image dimensions exceed 16384.');
  }
  return { width, height };
}

/** Omission leaves the number of references up to the provider. */
export function parseMaxImageEditRefs(value: unknown): number | undefined {
  if (value !== undefined && (!isNumber(value) || !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('maxEditRefs must be a nonnegative safe integer.');
  }
  return value;
}

/** Draw a fresh unsigned 32-bit seed per request, including each edit. */
export function randomImageSeed(): number {
  return randomInt(2 ** 32);
}

/** Validate the request preference independently of the returned image format. */
export function parsePreferredImageFormat(value: unknown): ImageGenSpec['preferredFormat'] {
  if (value !== undefined && value !== 'png' && value !== 'jpeg') {
    throw new Error('preferredFormat must be "png" or "jpeg".');
  }
  return value;
}

/** Check conversion settings before issuing a billable request. */
export function parseImageConversionCmd(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isString(value) || !value.includes('{input}') || !value.includes('{output}')) {
    throw new Error('imageConversionCmd must be a command containing {input} and {output}.');
  }
  return value.trim();
}

/** Chat image model and shared messager limits. */
export interface ImageGenerationSettings {
  imageGen?: ImageGenSpec;
  localTools?: readonly LocalToolSpec[];
  imageWidthLimit?: number;
  imageHeightLimit?: number;
  dailyImageGenLimit?: number;
  weeklyImageGenLimit?: number;
}

type ImageLog = (line: string, failed?: boolean) => void;

/** A local tool call may fail before it ever makes an Images API request. */
export class ImageCallLog {
  private stage = 'arguments';
  public status?: number;
  public dimensions?: string;
  public bytes?: number;
  private operation = 'unknown';
  private started?: number;

  public constructor(private readonly write: ImageLog, private readonly call: number) {}

  public step(stage: string): void {
    this.stage = stage;
  }

  public references(count: number): void {
    this.operation = `${count ? 'edit' : 'generate'} refs=${count}`;
  }

  public request(timeoutMs: number, limit: string, seed?: number): void {
    this.stage = 'network';
    this.started = performance.now();
    this.write(`call=${this.call} operation=${this.operation} request=started timeoutMs=${timeoutMs} limit=${limit}` +
      (seed === undefined ? '' : ` seed=${seed}`));
  }

  public finish(failed: boolean, error?: unknown): void {
    const fields = [
      `call=${this.call} operation=${this.operation}`,
      failed ? `failed stage=${this.stage}` : 'completed',
      this.started === undefined ? 'request=none' : `elapsedMs=${Math.round(performance.now() - this.started)}`
    ];
    if (this.status !== undefined) {
      fields.push(`http=${this.status}`);
    }
    if (this.dimensions) {
      fields.push(`size=${this.dimensions}`);
    }
    if (this.bytes !== undefined) {
      fields.push(`bytes=${this.bytes}`);
    }
    // Raw messages can include JSON arguments, file paths, URLs, or response bodies.
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    if (isRecord(cause) && isString(cause.code) && /^[A-Z][A-Z0-9_]{1,63}$/.test(cause.code)) {
      fields.push(`cause=${cause.code}`);
    } else if (cause instanceof Error && cause.message === 'unexpected redirect') {
      fields.push('cause=redirect');
    }
    this.write(fields.join(' '), failed);
  }
}

/** A dedicated model takes precedence over hosted generation and respects the local allowlist. */
export function supportsImageGeneration(settings: ImageGenerationSettings, apiTools: readonly ApiToolSpec[] = []): boolean {
  if (settings.dailyImageGenLimit === 0 || settings.weeklyImageGenLimit === 0) {
    return false;
  }
  if (settings.imageGen !== undefined) {
    return settings.localTools === undefined ||
      settings.localTools.some(tool => (isString(tool) ? tool : tool.type) === 'image_generation');
  }
  return parseApiTools(apiTools).some((tool) => tool.type === 'image_generation');
}

/** Applies size settings and reserves quota before provider requests. */
export class ImageGenerationPolicy {
  public readonly enabled: boolean;
  public readonly model?: string;
  public readonly maxEditRefs?: number;
  public readonly preferredFormat?: ImageGenSpec['preferredFormat'];
  public readonly randomSeed: boolean;
  public readonly imageConversionCmd?: string;
  /** Maximum width and height for the prompt and returned image validation. */
  public readonly size: string;
  private readonly quota: ImageGenerationQuota;

  public constructor(
    settings: ImageGenerationSettings = {},
    apiTools: readonly ApiToolSpec[] = [],
    mode: TokenUsageMode = DEFAULT_TOKEN_USAGE_MODE,
    usageFile?: string | (() => string),
    public readonly log?: ImageLog
  ) {
    const defaults = DEFAULT_IMAGE_SIZE[mode];
    const width = parseImageDimension(settings.imageWidthLimit === undefined ? defaults.width : settings.imageWidthLimit);
    const height = parseImageDimension(settings.imageHeightLimit === undefined ? defaults.height : settings.imageHeightLimit);
    this.size = `${width}x${height}`;
    this.model = settings.imageGen?.model;
    this.maxEditRefs = parseMaxImageEditRefs(settings.imageGen?.maxEditRefs);
    this.preferredFormat = parsePreferredImageFormat(settings.imageGen?.preferredFormat);
    this.randomSeed = settings.imageGen?.randomSeed === true;
    this.imageConversionCmd = parseImageConversionCmd(settings.imageGen?.imageConversionCmd);
    this.quota = new ImageGenerationQuota(settings.dailyImageGenLimit, settings.weeklyImageGenLimit, usageFile);
    this.enabled = supportsImageGeneration(settings, apiTools);
  }

  /** Allow automatic sizing unless the configured tool requests a size within both limits. */
  public tools(apiTools: readonly ApiToolDefinition[]): ApiToolDefinition[] {
    const tools = apiTools.filter((tool) => tool.type !== 'image_generation');
    if (!this.enabled || this.model !== undefined) {
      return tools;
    }
    const configured = apiTools.find((tool) => tool.type === 'image_generation');
    let size = 'auto';
    if (configured?.size !== undefined && configured.size !== 'auto') {
      const requested = parseImageSize(configured.size);
      const limit = parseImageSize(this.size);
      if (requested.width <= limit.width && requested.height <= limit.height) {
        size = configured.size as string;
      }
    }
    const options: Record<string, unknown> = { ...configured };
    if (configured?.output_format === 'png' || configured?.background === 'transparent') {
      options.output_format = 'png';
      delete options.output_compression;
    } else {
      options.output_format = 'jpeg';
      options.output_compression = 90;
    }
    return [...tools, { ...options, type: 'image_generation', size }];
  }

  /** Shared across conversations and retries. Unused slots are released only after a known response. */
  public async reserve(): Promise<ImageGenerationReservation | undefined> {
    return this.enabled ? this.quota.reserve() : undefined;
  }
}

/** Validate the frame, scan boundaries and end marker, skipping length-delimited metadata. */
function jpegDimensions(data: Buffer): { width: number; height: number } {
  let offset = 2; // Start of image signature was checked by decodeImage.
  let dimensions: { width: number; height: number } | undefined;
  const components = new Set<number>();
  let scanned = false;
  while (data[offset] === 0xff) {
    while (data[offset] === 0xff) {
      offset++;
    }
    const marker = data[offset++];
    if (marker === 0xd9 && dimensions && scanned) {
      return dimensions;
    }
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9) || offset + 2 > data.length) {
      break;
    }
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) {
      break;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (dimensions || length < 11 || length !== 8 + 3 * data[offset + 7]) {
        break;
      }
      dimensions = { width: data.readUInt16BE(offset + 5), height: data.readUInt16BE(offset + 3) };
      for (let i = offset + 8; i < offset + length; i += 3) {
        components.add(data[i]);
      }
      if (components.size !== data[offset + 7]) {
        break;
      }
    }
    if (marker === 0xda) {
      const count = data[offset + 2];
      if (!dimensions || !count || count > components.size || length !== 6 + 2 * count) {
        break;
      }
      const scanComponents = new Set<number>();
      for (let i = 0; i < count; i++) {
        const component = data[offset + 3 + i * 2];
        if (!components.has(component)) {
          throw new Error('Provider returned a JPEG with an unknown scan component.');
        }
        if (scanComponents.has(component)) {
          throw new Error('Provider returned a JPEG with a duplicate scan component.');
        }
        scanComponents.add(component);
      }
      // In compressed data, FF 00 is a literal FF and restart markers do not end a scan.
      offset += length;
      let hasData = false;
      while (offset < data.length) {
        const boundary = data.indexOf(0xff, offset);
        if (boundary < 0) {
          break;
        }
        hasData ||= boundary > offset;
        offset = boundary;
        while (data[offset + 1] === 0xff) {
          offset++;
        }
        const code = data[offset + 1];
        if (code === 0) {
          hasData = true;
        } else if (code < 0xd0 || code > 0xd7 || code === undefined) {
          break;
        }
        offset += 2;
      }
      if (!hasData) {
        break;
      }
      scanned = true;
      continue;
    }
    offset += length;
  }
  throw new Error('Provider returned an incomplete or malformed JPEG.');
}

/** Validate the single zlib stream shared by all IDAT chunks, including Adam7 passes. */
function validatePngPixels(data: Buffer, compressed: Buffer, width: number, height: number): void {
  const depth = data[24];
  const color = data[25];
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
  if (!channels || !depths.includes(depth) || data[26] !== 0 || data[27] !== 0 || data[28] > 1) {
    throw new Error('Provider returned an invalid PNG header.');
  }
  // Each pass starts at (x, y), sampling every dx columns and dy rows.
  const passes = data[28] === 0 ? [[0, 0, 1, 1]] : [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]
  ];
  const rows: { count: number; stride: number }[] = [];
  let expected = 0;
  for (const [x, y, dx, dy] of passes) {
    if (x >= width || y >= height) {
      continue;
    }
    const count = Math.ceil((height - y) / dy);
    const pixels = Math.ceil((width - x) / dx);
    const stride = 1 + Math.ceil(pixels * channels * depth / 8); // Filter byte plus packed pixels.
    rows.push({ count, stride });
    expected += count * stride;
  }
  if (expected > MAX_PNG_SCANLINE_BYTES) {
    throw new Error('Provider returned a PNG exceeding the decompressed size limit.');
  }
  let result: unknown;
  try {
    result = inflateSync(compressed, { maxOutputLength: expected, info: true });
  } catch {
    throw new Error('Provider returned incomplete or malformed PNG pixel data.');
  }
  if (!isRecord(result) || !Buffer.isBuffer(result.buffer) || result.buffer.length !== expected ||
    !isRecord(result.engine) || result.engine.bytesWritten !== compressed.length) {
    throw new Error('Provider returned an incorrect amount of PNG pixel data.');
  }
  let offset = 0;
  for (const { count, stride } of rows) {
    for (let row = 0; row < count; row++, offset += stride) {
      if (result.buffer[offset] > 4) {
        throw new Error('Provider returned an invalid PNG row filter.');
      }
    }
  }
}

/** Check PNG framing and checksums before decompressing the image data. */
function validatePng(data: Buffer, width: number, height: number): void {
  let offset = 8; // decodeImage already checked the PNG signature.
  const compressed = Buffer.allocUnsafe(data.length);
  let imageBytes = 0;
  const color = data[25];
  let hasPalette = false;
  let startedData = false;
  let endedData = false;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) {
      break;
    }
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) {
        break;
      }
    } else if (type === 'IHDR') {
      break;
    } else if (type === 'PLTE') {
      // Each RGB entry occupies three bytes. Indexed pixels must be able to address every entry.
      const maxEntries = color === 3 ? Math.min(256, 2 ** data[24]) : 256;
      if (hasPalette || startedData || color === 0 || color === 4 ||
        !length || length % 3 !== 0 || length > maxEntries * 3) {
        throw new Error('Provider returned an invalid PNG palette.');
      }
      hasPalette = true;
    } else if (type === 'IDAT') {
      if (color === 3 && !hasPalette) {
        throw new Error('Provider returned an indexed PNG without a palette before image data.');
      }
      if (endedData) {
        break;
      }
      startedData = true;
      imageBytes += data.copy(compressed, imageBytes, offset + 8, end);
    } else if (type === 'IEND') {
      if (length === 0 && imageBytes > 0 && end + 4 === data.length) {
        return validatePngPixels(data, compressed.subarray(0, imageBytes), width, height);
      }
      break;
    } else if (startedData) {
      endedData = true;
    }
    offset = end + 4;
  }
  throw new Error('Provider returned an incomplete or malformed PNG.');
}

/** Extracts completed hosted images. */
export function generatedImages(output: readonly ResponseItem[], size?: string): ImageFile[] {
  return output.filter((item) => item.type === 'image_generation_call').map((item) => {
    if (item.status !== 'completed' || !isString(item.result)) {
      throw new Error('Provider returned an incomplete image generation result.');
    }
    return decodeGeneratedImage(item.result, size);
  });
}

/** Checks generated image dimensions from the bytes, independently of provider metadata. */
export function decodeGeneratedImage(base64: string, size?: string, log?: ImageCallLog, maxBytes?: number): ImageFile {
  const limit = size === undefined ? DEFAULT_IMAGE_SIZE[DEFAULT_TOKEN_USAGE_MODE] : parseImageSize(size);
  const { bytes: data, mimeType } = decodeImage(base64, maxBytes);
  if (log) {
    log.bytes = data.length;
  }
  let dimensions: { width: number; height: number };
  if (mimeType === 'image/jpeg') {
    dimensions = jpegDimensions(data);
  } else if (mimeType === 'image/png') {
    if (data.length < 33) {
      throw new Error('Provider returned an incomplete PNG header.');
    }
    dimensions = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  } else {
    throw new Error('Provider must return a PNG or JPEG image with dimensions.');
  }
  const { width, height } = dimensions;
  if (log) {
    log.dimensions = `${width}x${height}`;
  }
  if (width === 0 || height === 0 || width > limit.width || height > limit.height) {
    log?.step('dimensions');
    throw new Error(`Generated image exceeds imageWidthLimit ${limit.width} or imageHeightLimit ${limit.height}, or has invalid dimensions.`);
  }
  if (mimeType === 'image/png') {
    validatePng(data, width, height);
  }
  return { data, filename: mimeType === 'image/jpeg' ? 'generated.jpg' : 'generated.png', mimeType };
}
