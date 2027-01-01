import { ContextLimits, LOW_CONTEXT } from '../context-limits';
import { CalculateTool } from './calculate';
import { CurrentTimeTool } from './current-time';
import { GenerateImageTool } from './generate-image';
import { GenerateMusicTool } from './generate-music';
import { LocalToolSpec, Tool } from './interface';
import { ReadUrlTool } from './read-url';
import { DuckDuckGoSearchProvider, WebSearchTool } from './web-search';
import { ReadImageTool } from './read-image';
import { ReadVideoTool } from './read-video';
import { isRecord, isString } from '../type-guards';

export const DEFAULT_TOOL_NAMES: readonly string[] = ['web_search', 'read_url', 'calculate', 'current_time', 'read_image', 'read_video'];

const factories = new Map<string, (limits: ContextLimits, imageTool?: GenerateImageTool, musicTool?: GenerateMusicTool) => Tool>([
  ['web_search', (limits) => new WebSearchTool(new DuckDuckGoSearchProvider(limits))],
  ['read_url', (limits) => new ReadUrlTool(limits)],
  ['calculate', () => new CalculateTool()],
  ['current_time', () => new CurrentTimeTool()],
  ['read_image', () => new ReadImageTool()],
  ['image_generation', (_, imageTool) => {
    if (!imageTool) {
      throw new Error('The local image_generation tool requires a chat-level imageGen configuration.');
    }
    return imageTool;
  }],
  ['music_generation', (_, _imageTool, musicTool) => {
    if (!musicTool) {
      throw new Error('The local music_generation tool requires a chat-level music configuration.');
    }
    return musicTool;
  }],
  ['read_video', () => new ReadVideoTool()]
]);

/** Registers a tool implementation, including replacement search backends. */
export function registerTool(name: string, factory: () => Tool): void {
  factories.set(name, factory);
}

export function hasTool(name: string): boolean {
  return factories.has(name);
}

export function listTools(): string[] {
  return [...factories.keys()].sort();
}

/** Normalizes local selection syntax and validates names against the registered tools. */
export function parseLocalTools(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('localTools must be an array of registered tool names or objects with a type.');
  }
  const names = value.map((entry: unknown, index) => {
    let name: unknown = entry;
    if (isRecord(entry)) {
      if (Object.keys(entry).some((key) => key !== 'type')) {
        throw new Error(`localTools[${index}] supports only the type field.`);
      }
      name = 'type' in entry ? entry.type : undefined;
    }
    if (!isString(name) || !hasTool(name)) {
      throw new Error(`localTools[${index}] must name a registered tool. Available: ${listTools().join(', ')}.`);
    }
    return name;
  });
  return [...new Set(names)];
}

/** Creates a per-replier tool set; an empty list disables tool calling. */
export function createTools(specs?: readonly LocalToolSpec[], limits = LOW_CONTEXT, imageTool?: GenerateImageTool,
  musicTool?: GenerateMusicTool): Tool[] {
  const defaults = [...DEFAULT_TOOL_NAMES, ...(imageTool ? ['image_generation'] : []), ...(musicTool ? ['music_generation'] : [])];
  return parseLocalTools(specs ?? defaults).map((name) => {
    const factory = factories.get(name);
    if (factory === undefined) {
      throw new Error(`Unknown tool "${name}". Available: ${listTools().join(', ')}.`);
    }
    const tool = factory(limits, imageTool, musicTool);
    if (tool.definition.name !== name) {
      throw new Error(`Tool "${name}" has a mismatching function name.`);
    }
    return tool;
  });
}
