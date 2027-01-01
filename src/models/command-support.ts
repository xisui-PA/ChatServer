import { promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_MODEL_TIMEOUT_MS } from '../limit';
import { getModelApiKey } from './credentials';
import {
  CliError,
  CommandLine,
  CommandLineSpec,
  optionalValue,
  parseCommandLine,
  promptHidden,
  requireValue,
  resolveConfigDir
} from './cli-support';
import { findModel, findProvider, getModelsPath, loadModels, ModelEntry, ModelsFile, ProviderConfig } from './model-store';
import { resolveModelTimeoutMs } from './responses-client';
import { createModelDispatcher, ModelEndpoint } from './model-http';

/**
 * Default prompt used by `test` when --prompt is not supplied.
 */
export const DEFAULT_PROMPT = 'Say hello in one short sentence.';

const COMMON_VALUE_FLAGS: Record<string, string> = {
  '--config_dir': 'configDir',
  '--config-dir': 'configDir',
  '-c': 'configDir'
};

const COMMON_BOOLEAN_FLAGS: Record<string, string> = {
  '-h': 'help',
  '--help': 'help'
};

/**
 * Parses options for one command, merging in the shared flags.
 */
export function parseCommandOptions(argv: string[], spec: CommandLineSpec): CommandLine {
  return parseCommandLine(argv, {
    valueFlags: { ...COMMON_VALUE_FLAGS, ...spec.valueFlags },
    booleanFlags: { ...COMMON_BOOLEAN_FLAGS, ...spec.booleanFlags }
  });
}

/**
 * Looks up a provider or fails with the available names.
 */
export async function requireProvider(
  configDir: string,
  name: string
): Promise<{ file: ModelsFile; provider: ProviderConfig }> {
  const file = await loadModels(configDir);
  const provider = findProvider(file, name);
  if (provider === undefined) {
    const available = file.providers.map((entry) => entry.provider).join(', ') || '(none)';
    throw new CliError(
      `Provider "${name}" not found in ${getModelsPath(configDir)}. Available: ${available}.`
    );
  }
  return { file, provider };
}

/**
 * Looks up a model within a provider or fails with the available names.
 */
export function requireModel(provider: ProviderConfig, name: string): ModelEntry {
  const model = findModel(provider, name);
  if (model === undefined) {
    const available = provider.models.map((entry) => entry.name).join(', ') || '(none)';
    throw new CliError(
      `Model "${name}" not found for provider "${provider.provider}". Available: ${available}.`
    );
  }
  return model;
}

/**
 * Reads the CLI timeout using the same validation as models.json and HTTP calls.
 */
export function modelTimeoutOption(
  value: string | undefined,
  fallback: number = DEFAULT_MODEL_TIMEOUT_MS
): number {
  try {
    return resolveModelTimeoutMs(value === undefined ? fallback : Number(value));
  } catch (error) {
    throw new CliError(`--timeout: ${(error as Error).message}`);
  }
}

/**
 * Reads a new API key from the command line, the environment, or a prompt.
 */
export async function newApiKey(cli: CommandLine, provider: string): Promise<string> {
  const fromOption = optionalValue(cli, 'apiKey');
  if (fromOption !== undefined && fromOption !== '') {
    return fromOption;
  }

  const fromEnvironment = process.env.OPENAI_API_KEY;
  if (fromEnvironment !== undefined && fromEnvironment !== '') {
    return fromEnvironment;
  }

  const value = await promptHidden(`API key for provider "${provider}": `);
  if (value === '') {
    throw new CliError('An API key is required.');
  }
  return value;
}

/**
 * Finds the API key used to call a provider's models.
 */
export async function existingApiKey(provider: ProviderConfig): Promise<string> {
  return getModelApiKey(provider.provider);
}

/** Resolves the same model alias, provider key, and timeout for every model-test command. */
export async function loadTestModel(cli: CommandLine): Promise<{
  configDir: string; provider: ProviderConfig; model: ModelEntry; endpoint: ModelEndpoint & { timeoutMs: number };
}> {
  const configDir = resolveConfigDir(optionalValue(cli, 'configDir'));
  const providerName = requireValue(cli, 'provider', '--provider');
  const name = requireValue(cli, 'name', '--name');
  const { file, provider } = await requireProvider(configDir, providerName);
  const model = requireModel(provider, name);
  const timeoutMs = modelTimeoutOption(optionalValue(cli, 'timeout'), provider.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS);
  const apiKey = await existingApiKey(provider);
  const dispatcher = createModelDispatcher(file.providers, timeoutMs);
  return { configDir, provider, model, endpoint: { baseUrl: provider.baseUrl, model: model.id, apiKey, timeoutMs, dispatcher } };
}

/** Check destinations before a billable request. Exclusive writes also guard creation races. */
export async function checkOutput(output: string, force: boolean): Promise<void> {
  if (!(await fs.stat(path.dirname(output))).isDirectory()) {
    throw new CliError('The output directory must already exist.');
  }
  try {
    const stat = await fs.lstat(output);
    if (!stat.isFile()) {
      throw new CliError('The output path must be a regular file.');
    }
    if (!force) {
      throw new CliError(`Output file already exists: ${output}. Use --force to overwrite it.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}
