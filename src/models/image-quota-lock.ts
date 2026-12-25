import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const abandoned = new Set<string>();

async function removeEmpty(directory: string): Promise<void> {
  try {
    await fs.rmdir(directory);
  } catch (error) {
    // Another waiter may have removed or replaced the empty directory.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw error;
    }
  }
}

/** Remove only this owner's marker, even when multiple waiters observed its death. */
async function release(directory: string, marker: string): Promise<void> {
  try {
    await fs.unlink(path.join(directory, marker));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  abandoned.delete(marker);
  await removeEmpty(directory);
}

async function recoverAbandonedLock(directory: string): Promise<void> {
  const entries = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  if (!entries.length) {
    // A previous owner may have exited between unlink and rmdir.
    await removeEmpty(directory);
    return;
  }
  if (abandoned.has(entries[0])) {
    await release(directory, entries[0]);
    return;
  }
  const match = /^([1-9]\d*)\.[0-9a-f-]{36}$/.exec(entries[0]);
  if (entries.length !== 1 || !match) {
    throw new Error(`Unexpected image quota lock contents in ${directory}`);
  }
  try {
    process.kill(Number(match[1]), 0);
  } catch (error) {
    // Access denied is not evidence that the owner exited.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      await release(directory, entries[0]);
    }
  }
}

/** Publish a populated directory atomically. A live, nonempty lock cannot be replaced. */
export async function withImageQuotaLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  const marker = `${process.pid}.${randomUUID()}`;
  const candidate = `${lock}.${marker}`;
  await fs.mkdir(candidate, { mode: 0o700 });
  let acquired = false;
  try {
    await fs.writeFile(path.join(candidate, marker), '', { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(candidate, lock);
        acquired = true;
        break;
      } catch (error) {
        if (attempt >= 100 || !['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
        await recoverAbandonedLock(lock);
        await delay(10);
      }
    }
    return await operation();
  } finally {
    // Cleanup must not make a committed reservation or refund appear to have failed.
    await release(acquired ? lock : candidate, marker).catch(error => {
      if (acquired) {
        abandoned.add(marker);
      }
      console.warn('[image-generation] lock cleanup failed:', error);
    });
  }
}
