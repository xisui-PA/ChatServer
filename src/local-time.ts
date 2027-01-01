/** Render an instant in the server's local timezone, using the offset at that instant. */
export function localTimestamp(date: Date, precision: 'seconds' | 'milliseconds' = 'milliseconds'): string {
  const offset = -date.getTimezoneOffset();
  const wallTime = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, precision === 'seconds' ? -5 : -1);
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  return `${wallTime}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
}

/** Source and cache timestamps remain absolute instants until the model input is built. */
export function localSourceTime(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? localTimestamp(date) : undefined;
}
