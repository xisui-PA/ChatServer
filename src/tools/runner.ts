import { MAX_TOOL_ARGUMENT_CHARS, MAX_TOOL_OUTPUT_CHARS } from '../limit';
import { GeneratedImageResult, GeneratedMusicResult, Tool, ToolExecutionContext, ToolImageResult } from './interface';
import { AudioFile, ImageFile } from '../messagers/interface';
import { CachedImage } from '../conversations/image-store';

interface ToolExecutionResult {
  output: string;
  images: readonly CachedImage[];
  generatedImage?: ImageFile;
  generatedMusic?: AudioFile;
}

/** Executes only the functions explicitly supplied to this replier. */
export class ToolRunner {
  private readonly tools = new Map<string, Tool>();

  public constructor(tools: readonly Tool[], private readonly maxOutputChars = MAX_TOOL_OUTPUT_CHARS) {
    for (const tool of tools) {
      if (this.tools.has(tool.definition.name)) {
        throw new Error(`Duplicate tool name "${tool.definition.name}".`);
      }
      this.tools.set(tool.definition.name, tool);
    }
  }

  /** Converts argument/execution errors into data the model can act on. */
  public async execute(name: string, encodedArgs: string, signal?: AbortSignal, context?: ToolExecutionContext): Promise<ToolExecutionResult> {
    const log = context?.imageCall;
    try {
      signal?.throwIfAborted();
      if (encodedArgs.length > MAX_TOOL_ARGUMENT_CHARS) {
        log?.step('argument-size');
        throw new Error('Tool arguments exceed the size limit.');
      }
      const tool = this.tools.get(name);
      if (tool === undefined) {
        log?.step('tool-disabled');
        throw new Error(`Tool "${name}" is not enabled.`);
      }
      log?.step('invalid-json');
      const args: unknown = JSON.parse(encodedArgs);
      log?.step('arguments');
      const result = await tool.execute(args, signal, context);
      if (result instanceof GeneratedMusicResult) {
        return { output: JSON.stringify({ ok: true, result: 'Music generated for delivery.' }), images: [], generatedMusic: result.audio };
      }
      if (result instanceof GeneratedImageResult) {
        log?.finish(false);
        return { output: JSON.stringify({ ok: true, result: 'Image generated for delivery.' }), images: [], generatedImage: result.image };
      }
      signal?.throwIfAborted();
      const images = result instanceof ToolImageResult ? result.images : [];
      const output = JSON.stringify({ ok: true, result: result instanceof ToolImageResult && result.data !== undefined ? result.data : result instanceof ToolImageResult
        ? images.map((image) => ({ imageId: image.id, messageId: image.messageId, status: 'attached',
          videoId: image.videoId, videoTimestampSeconds: image.videoTimestampSeconds })) : result });
      if (output.length > this.maxOutputChars) {
        throw new Error('Tool output exceeds the size limit.');
      }
      return { output, images };
    } catch (error) {
      if (signal?.aborted) {
        log?.step('cancelled');
      }
      log?.finish(true, error);
      signal?.throwIfAborted();
      return { output: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Tool execution failed.' }), images: [] };
    }
  }
}
