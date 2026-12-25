import { createHmac, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type { ConversationMessage } from './messagers/interface';

/** Keep message previews to one character. Never pass raw payloads or errors. */
export type Trace = (line: string) => void;

let key: Buffer | undefined;
let characters: Intl.Segmenter | undefined;

/** Preserve emoji and combining marks while keeping previews on one log line. */
function traceFirstChar(text: string): string {
  characters ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const visible = text.replace(/^[\s\p{Cc}\p{Cf}]+/u, '');
  return JSON.stringify(characters.segment(visible).containing(0)?.segment ?? '');
}

/** Keep previews in the same order as their message labels in a batch. */
export function traceMessages(messages: readonly ConversationMessage[]): string {
  return `messages=${messages.map(source => traceId(source.id))} firstChar=${messages.map(source => traceFirstChar(source.text))}`;
}

/** Correlate sources across the adapter and queue without storing WeChat IDs. */
export function traceId(id: string | undefined): string {
  key ??= randomBytes(32);
  return id === undefined ? '-' : createHmac('sha256', key).update(id).digest('hex').slice(0, 12);
}

/** Keep diagnostic I/O off the receive path, including when the disk is slow or full. */
export function createVerboseLog(configDir: string) {
  const file = path.join(configDir, 'chatserver-verbose.log');
  const stream = createWriteStream(file, { flags: 'a', mode: 0o600 });
  stream.once('open', () => console.log(`[verbose] writing diagnostics to ${file}`));
  const done = finished(stream).catch((error: NodeJS.ErrnoException) => {
    console.error(`[verbose] unable to write ${file} (${error.code ?? 'I/O error'}), logging disabled`);
  });
  let skipped = 0;
  const write: Trace = (line) => {
    if (!stream.writable || stream.writableNeedDrain) {
      skipped++;
      return;
    }
    const prefix = `${new Date().toISOString()} [pid=${process.pid}]`;
    if (skipped) {
      stream.write(`${prefix} skipped ${skipped} log lines while disk was busy\n`);
      skipped = 0;
    }
    stream.write(`${prefix} ${line}\n`);
  };
  return {
    write,
    close() {
      stream.end();
      return done;
    }
  };
}
