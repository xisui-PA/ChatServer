import { randomInt } from 'node:crypto';
import { isNumber } from '../type-guards';

/** Omission leaves the number of references up to the provider. */
export function parseMaxEditRefs(value: unknown): number | undefined {
  if (value !== undefined && (!isNumber(value) || !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('maxEditRefs must be a nonnegative safe integer.');
  }
  return value;
}

/** Draw a fresh unsigned 32-bit seed per request, including each edit. */
export function randomMediaSeed(): number {
  return randomInt(2 ** 32);
}
