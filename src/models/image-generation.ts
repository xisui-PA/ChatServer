import { DEFAULT_TOKEN_USAGE_MODE, TokenUsageMode } from '../context-limits';
import { DEFAULT_DAILY_IMAGE_GEN_LIMIT, DEFAULT_IMAGE_SIZE } from '../limit';
import { ImageFile } from '../messagers/interface';
import { decodeImage } from '../messagers/images';
import { ApiToolDefinition, ApiToolSpec } from '../tools/interface';
import { parseApiTools } from '../tools/api';
import type { ResponseItem } from './responses-client';
import { isNumber, isString } from '../type-guards';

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

/** Messenger-level settings; generation always uses the selected model's hosted tool. */
export interface ImageGenerationSettings {
  imageGeneration?: boolean;
  imageWidthLimit?: number;
  imageHeightLimit?: number;
  dailyImageGenLimit?: number;
}

/** Explicit enable/disable takes precedence over hosted-tool detection. */
export function supportsImageGeneration(settings: ImageGenerationSettings, apiTools: readonly ApiToolSpec[] = []): boolean {
  return settings.imageGeneration ?? parseApiTools(apiTools).some((tool) => tool.type === 'image_generation');
}

interface DailyUsage {
  day: string;
  used: number;
}

/** A reserved request permits at most one image call, including on ambiguous failures. */
export interface ImageGenerationReservation {
  finish(used: number): Promise<void>;
}

/** Applies size settings and reserves process-local daily quota before provider requests. */
export class ImageGenerationPolicy {
  public readonly enabled: boolean;
  /** Maximum width and height for the prompt and returned image validation. */
  public readonly size: string;
  private readonly dailyLimit: number;
  private usage?: DailyUsage;

  public constructor(
    settings: ImageGenerationSettings = {},
    apiTools: readonly ApiToolSpec[] = [],
    mode: TokenUsageMode = DEFAULT_TOKEN_USAGE_MODE
  ) {
    const defaults = DEFAULT_IMAGE_SIZE[mode];
    const width = parseImageDimension(settings.imageWidthLimit === undefined ? defaults.width : settings.imageWidthLimit);
    const height = parseImageDimension(settings.imageHeightLimit === undefined ? defaults.height : settings.imageHeightLimit);
    this.size = `${width}x${height}`;
    this.dailyLimit = settings.dailyImageGenLimit ?? DEFAULT_DAILY_IMAGE_GEN_LIMIT;
    if (!Number.isSafeInteger(this.dailyLimit) || this.dailyLimit < 0) {
      throw new Error('dailyImageGenLimit must be a nonnegative safe integer.');
    }
    this.enabled = supportsImageGeneration(settings, apiTools) && this.dailyLimit > 0;
  }

  /** Allow automatic sizing unless the configured tool requests a size within both limits. */
  public tools(apiTools: readonly ApiToolDefinition[]): ApiToolDefinition[] {
    const tools = apiTools.filter((tool) => tool.type !== 'image_generation');
    if (!this.enabled || this.dailyLimit === 0) {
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
    if (!this.enabled || this.dailyLimit === 0) {
      return undefined;
    }
    const usage = this.currentUsage();
    if (usage.used >= this.dailyLimit) {
      return undefined;
    }
    // No await between checking and reserving: concurrent callers share this allowance.
    usage.used += 1;
    let finished = false;
    return { finish: async (used) => {
      if (finished || !Number.isSafeInteger(used) || used < 0) {
        throw new Error('Invalid image generation quota settlement.');
      }
      finished = true;
      // A request crossing midnight settles against its original day only.
      const current = this.currentUsage();
      if (current === usage) {
        current.used += used - 1;
      }
    } };
  }

  private currentUsage(): DailyUsage {
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (this.usage?.day !== day) {
      this.usage = { day, used: 0 };
    }
    return this.usage;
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

/** Checks generated image dimensions from the bytes, independently of provider metadata. */
export function generatedImages(output: readonly ResponseItem[], size?: string): ImageFile[] {
  const limit = size === undefined ? DEFAULT_IMAGE_SIZE[DEFAULT_TOKEN_USAGE_MODE] : parseImageSize(size);
  return output.filter((item) => item.type === 'image_generation_call').map((item) => {
    if (item.status !== 'completed' || !isString(item.result)) {
      throw new Error('Provider returned an incomplete image generation result.');
    }
    const { bytes: data, mimeType } = decodeImage(item.result);
    let dimensions: { width: number; height: number };
    if (mimeType === 'image/jpeg') {
      dimensions = jpegDimensions(data);
    } else if (mimeType === 'image/png' && data.length >= 24 && data.toString('ascii', 12, 16) === 'IHDR') {
      dimensions = { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    } else {
      throw new Error('Provider must return a PNG or JPEG image with dimensions.');
    }
    const { width, height } = dimensions;
    if (width === 0 || height === 0 || width > limit.width || height > limit.height) {
      throw new Error(`Generated image exceeds imageWidthLimit ${limit.width} or imageHeightLimit ${limit.height}, or has invalid dimensions.`);
    }
    return { data, filename: mimeType === 'image/jpeg' ? 'generated.jpg' : 'generated.png', mimeType };
  });
}
