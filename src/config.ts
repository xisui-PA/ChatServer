import { ContextLimits, ContextOverrides, DEFAULT_TOKEN_USAGE_MODE, resolveContextLimits, TokenUsageMode } from './context-limits';
import { DEFAULT_IMAGE_SIZE, MIN_MEMORY_TOKEN_LIMIT, MAX_VIDEO_FRAMES_PER_MINUTE } from './limit';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';
import { hasFilter, listFilters } from './filters/registry';
import { hasMessager, listMessagers } from './messagers/registry';
import { parseModelReference } from './models/reference';
import { parseLocalTools } from './tools/registry';
import { ApiToolDefinition, ApiToolSpec, LocalToolSpec } from './tools/interface';
import { parseApiTools } from './tools/api';
import { parseImageConversionCmd, parseImageDimension, parsePreferredImageFormat } from './models/image-generation';
import { parseMaxEditRefs } from './models/media-generation';
import { parseImageGenLimits } from './models/image-generation-quota';
import { isBoolean, isNumber, isRecord, isString } from './type-guards';

/** Configuration for a registered messager implementation. */
export interface ModelReplierSpec {
  model: string;
  maxVideoFramesPerMinute?: number;
}

export interface MessagerTask {
  name: string;
  chatId: string;
  prompt: string;
  cron: string;
  /** Hours of inactivity required at the scheduled time. Zero disables the check. */
  silentChatOnly?: number;
}

export interface MessagerSpec {
  /** Registered messager name, e.g. `wechat`. */
  name: string;
  /** Reply model reference in <provider>/<model id> format. */
  replier: string | ModelReplierSpec;
  /** Optional identity, tone, and conversational style for the replier. */
  persona?: string;
  /** Per-conversation budget shared by memory notes and confirmed replies. */
  memoryTokenLimit?: number;
  /** Sender ID authorized to query server status in a direct chat. */
  mainAccount?: string;
  /** Operator prompts scheduled for specific conversation IDs. */
  tasks?: readonly MessagerTask[];
  /** Local names or { type } objects; omitted enables all built-ins, [] disables them. */
  localTools?: readonly LocalToolSpec[];
  /** Hosted type strings or definition objects; omitted or [] disables hosted tools. */
  apiTools?: readonly ApiToolSpec[];
  /** Maximum generated image width in pixels. Defaults to the token usage mode’s image size. */
  imageWidthLimit?: number;
  /** Maximum generated image height in pixels. Defaults to the token usage mode’s image size. */
  imageHeightLimit?: number;
  /** Optional daily allowance in place of the weekly allowance. Zero disables generation. */
  dailyImageGenLimit?: number;
  /** Shared weekly allowance, defaulting to 70. Zero disables generation. */
  weeklyImageGenLimit?: number;
  /** Options passed to the messager factory. */
  options?: Readonly<Record<string, unknown>>;
}

/** Configuration for a registered filter implementation. */
export interface FilterSpec {
  /** Registered filter name, e.g. `ignore-sender`. */
  type: string;
  /** Required for type "model": <provider>/<model id>. */
  model?: string;
  /** Positive integer video sampling limit for this filter model; defaults to 4. */
  maxVideoFramesPerMinute?: number;
  /** Options passed to the filter factory. */
  options?: Readonly<Record<string, unknown>>;
}

/** Speech-to-text configuration for one chat pipeline. */
export interface SttSpec {
  type: 'model';
  /** Required speech-to-text model in <provider>/<model id> format. */
  model: string;
  /** Optional command using {input}/{output} filenames to convert audio to WAV before upload. */
  audioConversionCmd?: string;
}

/** Text-to-speech provider and speech-endpoint options for one chat pipeline. */
export interface TtsSpec {
  type: 'model';
  model: string;
  options?: Readonly<Record<string, unknown>>;
}

/** Dedicated mlx-serve model for the local music_generation tool. */
export interface MusicSpec {
  type: 'model';
  model: string;
  maxEditRefs?: number;
  randomSeed?: boolean;
  audioConversionCmd?: string;
}

/** Dedicated Images API model for the local image_generation tool. */
export interface ImageGenSpec {
  type: 'model';
  model: string;
  /** Maximum input images per edit. Zero disables editing, omission leaves it unlimited. */
  maxEditRefs?: number;
  /** Output preference for generation and edits. Omit to use the provider default. */
  preferredFormat?: 'png' | 'jpeg';
  /** Send a fresh seed for each generation or edit when the provider supports it. */
  randomSeed?: boolean;
  /** Trusted shell command applied to every generated or edited image. */
  imageConversionCmd?: string;
}

/**
 * One chat pipeline: a messager plus the filters applied to inbound messages.
 */
export interface ChatDefinition {
  /** Messager implementation receiving and sending messages. */
  messager: MessagerSpec;
  /** Optional speech-to-text configuration. Omit to ignore voice input. */
  stt?: SttSpec;
  /** Optional speech synthesis, used only for explicitly requested voice replies. */
  tts?: TtsSpec;
  /** Optional dedicated image model, independent of the chat provider. */
  imageGen?: ImageGenSpec;
  music?: MusicSpec;
  /** Filters deciding whether a message should be replied to. */
  filters: readonly FilterSpec[];
}

/**
 * Structure of config.json, used to create the chat server.
 */
export interface ChatServerOptions {
  tokenUsageMode?: TokenUsageMode;
  contextLimits?: ContextOverrides;
  /** Chat pipelines served by this process. */
  chats: readonly ChatDefinition[];
}

/**
 * Values used when the config file does not specify an option.
 */
export const DEFAULT_CONFIG: ChatServerOptions = {
  tokenUsageMode: DEFAULT_TOKEN_USAGE_MODE,
  chats: []
};

/**
 * Raised for malformed config files or invalid configuration values.
 */
export class ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * A config file plus the values that were resolved from it.
 */
export interface LoadedConfig {
  values: ChatServerOptions;
  /** Path of the config file that was read. */
  configPath: string;
  /** True when the file did not exist and a default one was written. */
  created: boolean;
}

export interface LoadConfigOptions {
  /** Set to true to create a missing config file. Defaults to false. */
  createIfMissing?: boolean;
}

/**
 * Returns true when `target` is an existing directory.
 */
async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Returns true when `target` exists.
 */
async function fileExists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes a config file containing the default values, creating parent directories.
 */
async function writeDefaultConfig(configPath: string): Promise<void> {
  await fsp.mkdir(path.dirname(configPath), { recursive: true });
  await fsp.writeFile(configPath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, 'utf8');
}

/**
 * Warns about keys that are not part of the schema.
 */
function warnUnknownKeys(record: Record<string, unknown>, known: readonly string[], where: string): void {
  const unknown = Object.keys(record).filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    console.warn(`[config] ignoring unknown option(s) in ${where}: ${unknown.join(', ')}`);
  }
}

/**
 * Normalizes filter fields from either a shorthand string or an object.
 */
function parseSpecFields(value: unknown, where: string): {
  type: string;
  options: Readonly<Record<string, unknown>>;
} {
  if (isString(value)) {
    if (value.trim() === '') {
      throw new ConfigError(`${where} must not be empty.`);
    }
    return { type: value.trim(), options: {} };
  }

  if (!isRecord(value)) {
    throw new ConfigError(
      `${where} must be a string or an object with a "type" and optional "options".`
    );
  }

  warnUnknownKeys(value, ['type', 'model', 'maxVideoFramesPerMinute', 'options'], where);

  if (!isString(value.type) || value.type.trim() === '') {
    throw new ConfigError(`${where}: "type" must be a non-empty string.`);
  }

  const options = value.options ?? {};
  if (!isRecord(options)) {
    throw new ConfigError(`${where}: "options" must be an object.`);
  }

  return { type: value.type.trim(), options };
}

/** Validates the syntax of a model reference without reading models.json. */
function modelReference(value: unknown, where: string): string {
  if (!isString(value) || !value.trim()) {
    throw new ConfigError(`${where} must be a non-empty <provider>/<model id> reference.`);
  }
  const reference = value.trim();
  try {
    parseModelReference(reference);
  } catch (error) {
    throw new ConfigError(`${where}: ${(error as Error).message}`);
  }
  return reference;
}

export function parseVideoFrameRate(value: unknown = MAX_VIDEO_FRAMES_PER_MINUTE, where = 'maxVideoFramesPerMinute'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ConfigError(`${where} must be a positive safe integer.`);
  }
  return value;
}

function parseReplier(value: unknown, where: string): string | ModelReplierSpec {
  if (isString(value)) {
    return modelReference(value, where);
  }
  if (!isRecord(value)) {
    throw new ConfigError(`${where} must be a model reference or an object with model and optional maxVideoFramesPerMinute.`);
  }
  warnUnknownKeys(value, ['model', 'maxVideoFramesPerMinute'], where);
  return { model: modelReference(value.model, `${where}.model`),
    maxVideoFramesPerMinute: parseVideoFrameRate(value.maxVideoFramesPerMinute, `${where}.maxVideoFramesPerMinute`) };
}

/** Parses a numeric image dimension and reports errors against its config field. */
function imageDimensionLimit(value: unknown, fallback: number, where: string): number {
  try {
    return parseImageDimension(value === undefined ? fallback : value);
  } catch {
    throw new ConfigError(`${where} must be an integer between 1 and 16384.`);
  }
}

/** Parse recurring schedules only. Croner also accepts one-off ISO timestamps. */
export function taskSchedule(cron: string): Cron {
  const job = new Cron(cron, { mode: '5-or-6-parts' });
  if (!job.getPattern() || !job.nextRun()) {
    throw new Error('Expected a recurring cron expression with a future run.');
  }
  return job;
}

function parseTasks(value: unknown, where: string): MessagerTask[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new ConfigError(`${where} must be an array.`);
  }
  return value.map((item, index) => {
    const location = `${where}[${index}]`;
    if (!isRecord(item)) {
      throw new ConfigError(`${location} must be an object.`);
    }
    warnUnknownKeys(item, ['name', 'chatId', 'prompt', 'cron', 'silentChatOnly'], location);
    const field = (key: string) => {
      const text = item[key];
      if (!isString(text) || !text.trim()) {
        throw new ConfigError(`${location}.${key} must be a non-empty string.`);
      }
      return text.trim();
    };
    const silentChatOnly = item.silentChatOnly;
    if (silentChatOnly !== undefined && (!isNumber(silentChatOnly) || !Number.isFinite(silentChatOnly) || silentChatOnly < 0)) {
      throw new ConfigError(`${location}.silentChatOnly must be a non-negative number of hours.`);
    }
    const task = {
      name: field('name'), chatId: field('chatId'), prompt: field('prompt'), cron: field('cron'),
      ...(silentChatOnly === undefined ? {} : { silentChatOnly })
    };
    try {
      taskSchedule(task.cron);
    } catch (error) {
      throw new ConfigError(`${location}.cron: ${(error as Error).message}`);
    }
    return task;
  });
}

/** Parses the chat transport and its bound reply model. */
function parseMessagerSpec(value: unknown, where: string, limits: ContextLimits): MessagerSpec {
  if (!isRecord(value)) {
    throw new ConfigError(`${where} must be an object with "name", "replier", and optional "options".`);
  }
  if (Object.hasOwn(value, 'tools')) {
    throw new ConfigError(`${where}.tools has been replaced by localTools; rename it and use apiTools for provider-hosted tools.`);
  }
  if (Object.hasOwn(value, 'imageGeneration')) {
    throw new ConfigError(`${where}.imageGeneration has been removed. Use "image_generation" in apiTools for hosted generation or a chat-level imageGen object for local generation. To disable both, set the daily or weekly image limit to 0.`);
  }
  if (Object.hasOwn(value, 'imageGenModel') || Object.hasOwn(value, 'maxImageEditRefs')) {
    throw new ConfigError(`Move ${where}.imageGenModel and maxImageEditRefs into a chat-level imageGen object with type "model", model and optional maxEditRefs. For hosted generation, remove these fields.`);
  }
  warnUnknownKeys(value, ['name', 'replier', 'persona', 'memoryTokenLimit', 'mainAccount', 'tasks', 'localTools', 'apiTools',
    'imageWidthLimit', 'imageHeightLimit', 'dailyImageGenLimit', 'weeklyImageGenLimit', 'options'], where);
  if (!isString(value.name) || !value.name.trim()) {
    throw new ConfigError(`${where}: "name" must be a non-empty registered messager name.`);
  }
  const name = value.name.trim();
  if (value.persona !== undefined &&
    (!isString(value.persona) || !value.persona.trim())) {
    throw new ConfigError(`${where}.persona must be a non-empty string.`);
  }
  const persona = (value.persona as string | undefined)?.trim();
  const memoryTokenLimit = value.memoryTokenLimit;
  if (memoryTokenLimit !== undefined && (!isNumber(memoryTokenLimit) || !Number.isInteger(memoryTokenLimit) ||
    memoryTokenLimit < MIN_MEMORY_TOKEN_LIMIT || memoryTokenLimit > limits.maxMemoryTokenLimit)) {
    throw new ConfigError(`${where}.memoryTokenLimit must be an integer between ${MIN_MEMORY_TOKEN_LIMIT} and ${limits.maxMemoryTokenLimit} for the configured modelInputTokens and maxMemoryTokenLimit.`);
  }
  if (value.mainAccount !== undefined &&
    (!isString(value.mainAccount) || !value.mainAccount.trim())) {
    throw new ConfigError(`${where}.mainAccount must be a non-empty sender ID.`);
  }
  const mainAccount = (value.mainAccount as string | undefined)?.trim();
  const defaultSize = DEFAULT_IMAGE_SIZE[limits.mode];
  const imageWidthLimit = imageDimensionLimit(value.imageWidthLimit, defaultSize.width, `${where}.imageWidthLimit`);
  const imageHeightLimit = imageDimensionLimit(value.imageHeightLimit, defaultSize.height, `${where}.imageHeightLimit`);
  let imageGenLimits;
  try {
    imageGenLimits = parseImageGenLimits(value.dailyImageGenLimit, value.weeklyImageGenLimit);
  } catch (error) {
    throw new ConfigError(`${where}.${(error as Error).message}`);
  }
  if (!hasMessager(name)) {
    throw new ConfigError(
      `${where}: unknown messager "${name}". Available: ${listMessagers().join(', ')}.`
    );
  }
  const options = value.options ?? {};
  if (!isRecord(options)) {
    throw new ConfigError(`${where}: "options" must be an object.`);
  }
  let localTools: string[] | undefined;
  if (value.localTools !== undefined) {
    try {
      localTools = parseLocalTools(value.localTools);
    } catch (error) {
      throw new ConfigError(`${where}.${(error as Error).message}`);
    }
  }
  let apiTools: ApiToolDefinition[] | undefined;
  if (value.apiTools !== undefined) {
    try {
      apiTools = parseApiTools(value.apiTools);
    } catch (error) {
      throw new ConfigError(`${where}.${(error as Error).message}`);
    }
  }
  return { name, replier: parseReplier(value.replier, `${where}.replier`), persona,
    tasks: parseTasks(value.tasks, `${where}.tasks`),
    memoryTokenLimit: memoryTokenLimit as number | undefined, mainAccount, options, localTools, apiTools,
    imageWidthLimit, imageHeightLimit, ...imageGenLimits };
}

/** Parses a filter specification and validates its registered name. */
function parseFilterSpec(value: unknown, where: string): FilterSpec {
  const filter = parseSpecFields(value, where);
  if (!hasFilter(filter.type)) {
    throw new ConfigError(
      `${where}: unknown filter "${filter.type}". ` +
        `Available: ${listFilters().join(', ')}.`
    );
  }
  if (filter.type === 'model') {
    return { ...filter, model: modelReference(isRecord(value) ? value.model : undefined, `${where}.model`),
      maxVideoFramesPerMinute: parseVideoFrameRate(isRecord(value) ? value.maxVideoFramesPerMinute : undefined, `${where}.maxVideoFramesPerMinute`) };
  }
  if (isRecord(value) && value.model !== undefined) {
    throw new ConfigError(`${where}: "model" is only supported for type "model".`);
  }
  if (isRecord(value) && value.maxVideoFramesPerMinute !== undefined) {
    throw new ConfigError(`${where}: maxVideoFramesPerMinute is only supported for model filters.`);
  }
  return filter;
}

function parseAudioConversionCmd(cmd: unknown, where: string): string | undefined {
  if (cmd !== undefined && (!isString(cmd) || !cmd.includes('{input}') || !cmd.includes('{output}'))) {
    throw new ConfigError(`${where}.audioConversionCmd must be a nonempty command containing {input} and {output}.`);
  }
  return cmd?.trim();
}

/** Validates the STT implementation, required model, and optional conversion command. */
function parseSttSpec(value: unknown, where: string): SttSpec {
  if (!isRecord(value)) {
    throw new ConfigError(`${where} must be an object with type "model"; replace old string STT references with { "type": "model", "model": "provider/model-id" }.`);
  }
  warnUnknownKeys(value, ['type', 'model', 'audioConversionCmd'], where);
  if (value.type !== 'model') {
    throw new ConfigError(`${where}.type must be "model".`);
  }
  const model = modelReference(value.model, `${where}.model`);
  return { type: 'model', model, audioConversionCmd: parseAudioConversionCmd(value.audioConversionCmd, where) };
}

/** Keeps application-controlled speech fields out of provider-specific options. */
function parseTtsSpec(value: unknown, where: string): TtsSpec {
  if (!isRecord(value) || value.type !== 'model') {
    throw new ConfigError(`${where} must be an object with type "model".`);
  }
  warnUnknownKeys(value, ['type', 'model', 'options'], where);
  const model = modelReference(value.model, `${where}.model`);
  const options = value.options === undefined ? {} : value.options;
  if (!isRecord(options)) {
    throw new ConfigError(`${where}.options must be an object.`);
  }
  for (const key of ['model', 'input', 'response_format', 'stream_format']) {
    if (Object.hasOwn(options, key)) {
      throw new ConfigError(`${where}.options.${key} is controlled by ChatServer.`);
    }
  }
  return { type: 'model', model, options };
}

function parseMusicSpec(value: unknown, where: string): MusicSpec {
  if (!isRecord(value) || value.type !== 'model') {
    throw new ConfigError(`${where} must be an object with type "model".`);
  }
  warnUnknownKeys(value, ['type', 'model', 'maxEditRefs', 'randomSeed', 'audioConversionCmd'], where);
  const model = modelReference(value.model, `${where}.model`);
  if (value.randomSeed !== undefined && !isBoolean(value.randomSeed)) {
    throw new ConfigError(`${where}.randomSeed must be a boolean.`);
  }
  const audioConversionCmd = parseAudioConversionCmd(value.audioConversionCmd, where);
  try {
    return {
      type: 'model', model, randomSeed: value.randomSeed ?? false,
      maxEditRefs: parseMaxEditRefs(value.maxEditRefs), audioConversionCmd
    };
  } catch (error) {
    throw new ConfigError(`${where}.${(error as Error).message}`);
  }
}

/** Validate the dedicated image model separately from shared messager limits. */
function parseImageGenSpec(value: unknown, where: string): ImageGenSpec {
  if (!isRecord(value) || value.type !== 'model') {
    throw new ConfigError(`${where} must be an object with type "model".`);
  }
  warnUnknownKeys(value, ['type', 'model', 'maxEditRefs', 'preferredFormat', 'randomSeed', 'imageConversionCmd'], where);
  const model = modelReference(value.model, `${where}.model`);
  if (value.randomSeed !== undefined && !isBoolean(value.randomSeed)) {
    throw new ConfigError(`${where}.randomSeed must be a boolean.`);
  }
  try {
    return {
      type: 'model', model,
      randomSeed: value.randomSeed ?? false,
      maxEditRefs: parseMaxEditRefs(value.maxEditRefs),
      preferredFormat: parsePreferredImageFormat(value.preferredFormat),
      imageConversionCmd: parseImageConversionCmd(value.imageConversionCmd)
    };
  } catch (error) {
    throw new ConfigError(`${where}.${(error as Error).message}`);
  }
}

/**
 * Validates one entry of the `chats` array.
 */
function parseChat(value: unknown, index: number, limits: ContextLimits): ChatDefinition {
  const where = `chats[${index}]`;

  if (!isRecord(value)) {
    throw new ConfigError(`${where} must be an object.`);
  }

  warnUnknownKeys(value, ['messager', 'filters', 'stt', 'tts', 'imageGen', 'music'], where);

  const messager = parseMessagerSpec(value.messager, `${where}.messager`, limits);

  const filtersValue = value.filters ?? [];
  if (!Array.isArray(filtersValue)) {
    throw new ConfigError(`${where}: "filters" must be an array.`);
  }

  const filters = filtersValue.map((filterValue, filterIndex) =>
    parseFilterSpec(filterValue, `${where}.filters[${filterIndex}]`)
  );

  const stt = value.stt === undefined ? undefined : parseSttSpec(value.stt, `${where}.stt`);
  const tts = value.tts === undefined ? undefined : parseTtsSpec(value.tts, `${where}.tts`);
  const imageGen = value.imageGen === undefined ? undefined : parseImageGenSpec(value.imageGen, `${where}.imageGen`);
  if (!imageGen && messager.localTools?.includes('image_generation')) {
    throw new ConfigError(`${where}.imageGen is required for the local image_generation tool.`);
  }
  const music = value.music === undefined ? undefined : parseMusicSpec(value.music, `${where}.music`);
  if (!music && messager.localTools?.includes('music_generation')) {
    throw new ConfigError(`${where}.music is required for the local music_generation tool.`);
  }
  return { messager, filters, stt, tts, imageGen, music };
}

/**
 * Validates a parsed JSON value and merges it over the defaults.
 */
function validateConfig(input: unknown, configPath: string): ChatServerOptions {
  if (!isRecord(input)) {
    throw new ConfigError(`${configPath} must contain a JSON object.`);
  }

  const record = input as Record<string, unknown>;
  warnUnknownKeys(record, ['$schema', 'contextLimits', ...Object.keys(DEFAULT_CONFIG)], configPath);

  const mode = record.tokenUsageMode === undefined ? DEFAULT_TOKEN_USAGE_MODE : record.tokenUsageMode;
  if (mode !== 'low' && mode !== 'high' && mode !== 'xhigh') {
    throw new ConfigError('tokenUsageMode must be low, high, or xhigh.');
  }
  if (record.contextLimits !== undefined && !isRecord(record.contextLimits)) {
    throw new ConfigError('contextLimits must be an object.');
  }
  const contextLimits = record.contextLimits === undefined ? undefined : { ...record.contextLimits };
  if (contextLimits && 'videoTranscriptTokens' in contextLimits) {
    console.warn('Ignoring contextLimits.videoTranscriptTokens. All modes use the low transcript budget.');
    delete contextLimits.videoTranscriptTokens;
  }
  const config: ChatServerOptions = { ...DEFAULT_CONFIG, tokenUsageMode: mode, contextLimits };
  let limits: ContextLimits;
  try {
    limits = resolveContextLimits(mode, config.contextLimits);
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }

  if (record.chats !== undefined) {
    if (!Array.isArray(record.chats)) {
      throw new ConfigError(`${configPath}: "chats" must be an array.`);
    }

    config.chats = record.chats.map((chat, index) => parseChat(chat, index, limits));
  }

  return config;
}

/**
 * Reads and validates a config file.
 */
async function readConfigFile(configPath: string): Promise<ChatServerOptions> {
  let contents: string;
  try {
    contents = await fsp.readFile(configPath, 'utf8');
  } catch (error) {
    throw new ConfigError(`Unable to read ${configPath}: ${(error as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    throw new ConfigError(`Invalid JSON in ${configPath}: ${(error as Error).message}`);
  }

  return validateConfig(parsed, configPath);
}

/** Loads config.json from the directory selected at invocation. */
export async function loadConfig(
  configDir: string,
  options: LoadConfigOptions = {}
): Promise<LoadedConfig> {
  const configPath = path.join(configDir, 'config.json');

  if (!options.createIfMissing && !(await isDirectory(configDir))) {
    throw new ConfigError(`Config folder not found: ${configDir}`);
  }

  let created = false;
  if (!(await fileExists(configPath))) {
    if (!options.createIfMissing) {
      throw new ConfigError(
        `Config file not found: ${configPath}. The config folder must contain config.json.`
      );
    }
    await writeDefaultConfig(configPath);
    created = true;
  }

  const values = await readConfigFile(configPath);
  return { values, configPath, created };
}
