import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { DEFAULT_WEEKLY_IMAGE_GEN_LIMIT } from '../limit';
import { isRecord, isString } from '../type-guards';
import { withImageQuotaLock } from './image-quota-lock';

/** Resolve the default only when neither allowance was supplied. */
export function parseImageGenLimits(daily: unknown, weekly: unknown) {
  if (daily !== undefined && weekly !== undefined) {
    throw new Error('dailyImageGenLimit and weeklyImageGenLimit are mutually exclusive.');
  }
  const value = daily !== undefined ? daily : weekly === undefined ? DEFAULT_WEEKLY_IMAGE_GEN_LIMIT : weekly;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${daily !== undefined ? 'dailyImageGenLimit' : 'weeklyImageGenLimit'} must be a nonnegative safe integer.`);
  }
  return daily !== undefined ? { dailyImageGenLimit: value } : { weeklyImageGenLimit: value };
}

interface Usage {
  week: string;
  days: number[];
}

/** A reservation is charged until a known response settles it. */
export interface ImageGenerationReservation {
  finish(used: number): Promise<void>;
}

/** Use local calendar dates, so daylight saving changes never shift a reset. */
function period() {
  const now = new Date();
  const day = (now.getDay() + 6) % 7;
  const monday = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - day));
  return { week: monday.toISOString().slice(0, 10), day };
}

interface Slot {
  week: string;
  day: number;
}

// Keep outstanding corrections across policy instances in the same process.
const corrections = new Map<string | ImageGenerationQuota, Usage>();
const pending = new Map<string | ImageGenerationQuota, Promise<void>>();

/** Seven daily counts also preserve usage when the configured period changes on restart. */
export class ImageGenerationQuota {
  public readonly limit: number;
  private readonly weekly: boolean;
  private memory?: Usage;

  public constructor(daily?: number, weekly?: number, private readonly usageFile?: string | (() => string)) {
    const limits = parseImageGenLimits(daily, weekly);
    this.weekly = limits.weeklyImageGenLimit !== undefined;
    this.limit = limits.dailyImageGenLimit ?? limits.weeklyImageGenLimit;
  }

  public async reserve(): Promise<ImageGenerationReservation | undefined> {
    if (!this.limit) {
      return undefined;
    }
    // Pin the original account even if the adapter changes accounts before settlement.
    const file = typeof this.usageFile === 'function' ? this.usageFile() : this.usageFile;
    const slot = await this.run(file);
    if (!slot) {
      return undefined;
    }
    let finished = false;
    return { finish: async used => {
      if (finished || !Number.isSafeInteger(used) || used < 0) {
        throw new Error('Invalid image generation quota settlement.');
      }
      finished = true;
      if (used === 1) {
        return;
      }
      await this.run(file, { ...slot, delta: used - 1 });
    } };
  }

  private async run(file?: string, settlement?: Slot & { delta: number }): Promise<Slot | undefined> {
    const key = file ?? this;
    const result = (pending.get(key) ?? Promise.resolve()).then(async () => {
      // Record a known outcome before any fallible I/O, including taking the lock.
      if (settlement) {
        if (settlement.week !== period().week) {
          return undefined;
        }
        let changes = corrections.get(key);
        if (changes?.week !== settlement.week) {
          changes = { week: settlement.week, days: Array<number>(7).fill(0) };
          corrections.set(key, changes);
        }
        changes.days[settlement.day] += settlement.delta;
      }
      const update = () => this.update(file, !settlement);
      return file ? withImageQuotaLock(file, update) : update();
    });
    const done = result.then(() => {}, () => {});
    pending.set(key, done);
    try {
      return await result;
    } catch (error) {
      // Never offer a billable tool without a recorded slot. Text replies can still proceed.
      console.warn('[image-generation] unable to update quota:', error);
      return undefined;
    } finally {
      if (pending.get(key) === done) {
        pending.delete(key);
      }
    }
  }

  /** Apply pending settlements and check the next reservation in one locked transaction. */
  private async update(file: string | undefined, reserve: boolean): Promise<Slot | undefined> {
    const key = file ?? this;
    const { week, day } = period();
    const usage = await this.read(week, file);
    const changes = corrections.get(key);
    if (changes?.week === week) {
      usage.days = usage.days.map((count, index) => Math.max(0, count + changes.days[index]));
    }
    const used = this.weekly ? usage.days.reduce((sum, count) => sum + count, 0) : usage.days[day];
    const granted = reserve && used < this.limit;
    if (granted) {
      usage.days[day]++;
    }
    if (granted || changes?.week === week) {
      await this.write(usage, file, granted);
    }
    corrections.delete(key);
    return granted ? { week, day } : undefined;
  }

  private async read(week: string, file?: string): Promise<Usage> {
    const empty = { week, days: Array<number>(7).fill(0) };
    if (!file) {
      return this.memory?.week === week ? this.memory : empty;
    }
    // A completed settlement may have survived a failed replacement or a process exit.
    const staged = file + '.settled';
    let data: unknown;
    let recovering = false;
    try {
      const saved = await fs.readFile(staged, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
        return undefined;
      });
      recovering = saved !== undefined;
      data = JSON.parse(saved ?? await fs.readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return empty;
      }
      throw error;
    }
    if (!isRecord(data) || data.version !== 1 || !isString(data.week) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(data.week) || new Date(data.week).getUTCDay() !== 1 ||
      !Array.isArray(data.days) || data.days.length !== 7 ||
      !data.days.every(count => Number.isSafeInteger(count) && count >= 0)) {
      throw new Error(`Invalid image generation usage file: ${file}`);
    }
    if (recovering) {
      await fs.rename(staged, file);
    }
    return data.week === week ? { week, days: data.days } : empty;
  }

  private async write(usage: Usage, file: string | undefined, granted: boolean): Promise<void> {
    if (!file) {
      this.memory = usage;
      return;
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    const staged = file + '.settled';
    try {
      await fs.writeFile(temporary, JSON.stringify({ version: 1, ...usage }), { mode: 0o600, flag: 'wx', flush: true });
      // A reservation must reach the main file before it can be used. A known outcome
      // can also be recovered by another process from the staged, complete snapshot.
      await fs.rename(temporary, granted ? file : staged);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
    if (!granted) {
      await fs.rename(staged, file).catch(error => console.warn('[image-generation] settlement saved for retry:', error));
    }
  }
}
