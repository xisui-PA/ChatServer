import {
  AUDIO_CLEANUP_RETRIES,
  AUDIO_CLEANUP_RETRY_DELAY_MS,
  AUDIO_CONVERSION_STDERR_CHARS,
  AUDIO_CONVERSION_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  MAX_MEDIA_BYTES,
  MAX_TIMER_MS
} from '../limit';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AudioFile, ImageFile } from '../messagers/interface';

/** Runs a configured command with bounded diagnostics, cancellation, and a process-tree deadline. */
async function runConversion(kind: 'Audio' | 'Image', command: string, directory: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: directory, shell: true, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const stop = (error: Error): void => {
      if (settled) {
        return;
      }
      if (child.pid !== undefined) {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.on('error', () => child.kill('SIGKILL'));
          killer.unref();
        } else {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
      }
      child.stderr?.destroy();
      child.unref();
      finish(error);
    };
    const abort = (): void => stop(signal?.reason instanceof Error ? signal.reason : new Error(`${kind} conversion cancelled.`));
    const timer = setTimeout(() => stop(new Error(`${kind} conversion timed out after ${timeoutMs} ms.`)), timeoutMs);
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(0, AUDIO_CONVERSION_STDERR_CHARS);
    });
    child.on('error', () => finish(new Error(`Unable to start ${kind.toLowerCase()}ConversionCmd. Check the command and installed converter.`)));
    child.on('close', (code) => finish(code === 0 ? undefined :
      new Error(`${kind} conversion failed (exit ${code ?? 'unknown'})${kind === 'Audio' && stderr.trim() ? `: ${stderr.trim()}` : '.'}`)));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
    }
  });
}

/** Run a trusted converter in a private working directory using only generated filenames. */
export async function convertMediaFile(
  kind: 'Audio' | 'Image',
  file: AudioFile | ImageFile,
  command: string,
  signal?: AbortSignal,
  timeoutMs = AUDIO_CONVERSION_TIMEOUT_MS
): Promise<Buffer> {
  signal?.throwIfAborted();
  const setting = `${kind.toLowerCase()}ConversionCmd`;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
    throw new Error(`${kind} conversion timeout must be a positive integer up to ${MAX_TIMER_MS}.`);
  }
  if (!command.includes('{input}') || !command.includes('{output}')) {
    throw new Error(`${setting} must contain {input} and {output} placeholders.`);
  }
  if (!file.data.byteLength || file.data.byteLength > MAX_MEDIA_BYTES) {
    throw new Error(`${kind} conversion input must be nonempty and no larger than ${MAX_MEDIA_BYTES / (1024 * 1024)} MiB.`);
  }
  const extension = path.extname(file.filename);
  const inputName = `input${/^\.[a-z0-9]+$/i.test(extension) ? extension : '.bin'}`;
  const audio = kind === 'Audio';
  const outputName = audio ? 'output.wav' : 'output.jpg';
  const outputType = audio ? 'WAV' : 'JPEG or PNG';
  const maxBytes = audio ? MAX_MEDIA_BYTES : MAX_IMAGE_BYTES;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `chatserver-${kind.toLowerCase()}-`));
  try {
    await fs.writeFile(path.join(directory, inputName), file.data, { mode: 0o600 });
    const expanded = command.replaceAll('{input}', inputName).replaceAll('{output}', outputName);
    await runConversion(kind, expanded, directory, timeoutMs, signal);
    signal?.throwIfAborted();
    const outputPath = path.join(directory, outputName);
    let stat;
    try {
      stat = await fs.lstat(outputPath);
    } catch {
      throw new Error(`${setting} did not create its {output} ${outputType} file.`);
    }
    if (!stat.isFile() || stat.size < (audio ? 44 : 1) || stat.size > maxBytes) {
      throw new Error(`Converted ${kind.toLowerCase()} must be a nonempty ${outputType} file no larger than ${maxBytes / (1024 * 1024)} MiB.`);
    }
    return await fs.readFile(outputPath, { signal });
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: AUDIO_CLEANUP_RETRIES, retryDelay: AUDIO_CLEANUP_RETRY_DELAY_MS });
  }
}
