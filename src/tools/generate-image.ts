import { MAX_MEMORY_ID_CHARS, MAX_TOOL_ARGUMENT_CHARS } from '../limit';
import { ImageFile, IncomingMessage } from '../messagers/interface';
import { decodeImage } from '../messagers/images';
import { readConversationImage } from '../models/conversation-input';
import { ImageGenerationPolicy } from '../models/image-generation';
import { ImageModel } from '../models/images-client';
import { ResponsesApiError } from '../models/responses-client';
import { GeneratedImageResult, stringArgument, Tool, toolArguments, ToolDefinition } from './interface';

/** Each reply gets a fresh instance, shared by all its tool rounds and retries. */
export class GenerateImageTool implements Tool {
  public readonly definition: ToolDefinition;
  private attempted = false;

  public constructor(
    private readonly model: ImageModel,
    private readonly policy: ImageGenerationPolicy,
    private readonly message?: IncomingMessage
  ) {
    const limit = policy.maxEditRefs;
    const properties: Record<string, unknown> = {
      prompt: { type: 'string', description: 'Self-contained instructions for the image model, including desired composition and aspect ratio.' }
    };
    if (limit !== 0) {
      properties.imageIds = {
        type: 'array', items: { type: 'string' },
        description: 'Use [] for new images. For edits, list conversation image IDs in order, starting with the image to edit. Never supply URLs or bytes.',
        ...(limit === undefined ? {} : { maxItems: limit })
      };
    }
    this.definition = {
      type: 'function', name: 'image_generation', strict: true,
      description: limit === 0 ? 'Generate one new image from text. Editing is unavailable.'
        : 'Generate or edit one image for an explicit request. The application delivers it automatically.',
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
    };
  }

  public forMessage(message: IncomingMessage): GenerateImageTool {
    return new GenerateImageTool(this.model, this.policy, message);
  }

  public async execute(args: unknown, signal?: AbortSignal): Promise<GeneratedImageResult> {
    signal?.throwIfAborted();
    if (this.attempted) {
      throw new Error('An image request was already made for this reply.');
    }
    const fields = toolArguments(args, ['prompt', 'imageIds']);
    const prompt = stringArgument(fields, 'prompt', MAX_TOOL_ARGUMENT_CHARS);
    const limit = this.policy.maxEditRefs;
    const ids = limit === 0 && fields.imageIds === undefined ? [] : fields.imageIds;
    if (!Array.isArray(ids)) {
      throw new Error('imageIds must be an array. Use [] to generate a new image.');
    }
    if (limit !== undefined && ids.length > limit) {
      throw new Error(limit === 0 ? 'Image editing is disabled.' : 'Too many edit references.');
    }
    const imageIds = ids.map(id => stringArgument({ imageId: id }, 'imageId', MAX_MEMORY_ID_CHARS));
    if (new Set(imageIds).size !== imageIds.length) {
      throw new Error('Each edit reference must have a distinct image ID.');
    }
    const references: ImageFile[] = [];
    for (const imageId of imageIds) {
      signal?.throwIfAborted();
      const image = this.message && await readConversationImage(this.message, imageId, signal);
      signal?.throwIfAborted();
      if (!image) {
        throw new Error('An edit reference is unavailable or expired. Ask for it again.');
      }
      const { bytes, mimeType } = decodeImage(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1));
      if (mimeType === 'image/gif') {
        throw new Error('Edit references must be PNG, JPEG or WebP.');
      }
      references.push({ data: bytes, mimeType, filename: `reference-${references.length + 1}.${mimeType.slice(6)}` });
    }
    this.attempted = true;
    const reservation = await this.policy.reserve();
    if (!reservation) {
      throw new Error('Image generation quota is unavailable.');
    }
    if (signal?.aborted) {
      await reservation.finish(0);
      signal.throwIfAborted();
    }
    try {
      const image = await this.model.generateImage({ prompt, references, sizeLimit: this.policy.size, format: 'jpeg' }, signal);
      await reservation.finish(1);
      return new GeneratedImageResult(image);
    } catch (error) {
      // Keep the reservation when the provider might have generated a billable image.
      if (error instanceof ResponsesApiError && error.status !== undefined &&
        error.status >= 400 && error.status < 500 && error.status !== 408) {
        await reservation.finish(0);
      }
      throw error;
    }
  }
}
