// Calendar helpers that mirror the app's Calendar-based code. They use the process time zone,
// which server.ts sets from MONEY_TIMEZONE (default Asia/Kolkata), like the phone's own clock.

export const DAY_MS = 24 * 60 * 60 * 1000;

export function monthBounds(time: number): [number, number] {
  const d = new Date(time);
  return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()];
}

export function endOfDay(time: number): number {
  const d = new Date(time);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime();
}

export function startOfDay(time: number): number {
  const d = new Date(time);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** [day] in the given month (0-based), clamped to the month's length (31 -> 28/29 in February). */
export function dateOnDay(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, ms = 0): number {
  const last = new Date(year, month + 1, 0).getDate();
  const clamped = Math.min(Math.max(day, 1), last);
  return new Date(year, month, clamped, hour, minute, second, ms).getTime();
}

export function monthKey(time: number): string {
  const d = new Date(time);
  return `${String(d.getFullYear()).padStart(4, "0")}_${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Local "YYYY-MM-DD". */
export function isoDate(time: number): string {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Parses "YYYY-MM-DD" as local midnight; throws on anything else. */
export function parseIsoDate(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`Invalid date "${s}": use YYYY-MM-DD`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(y, mo - 1, d);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) throw new Error(`Invalid date "${s}"`);
  return t.getTime();
}

/** [time] moved by whole months, clamped to the month's length like Calendar.add (31 Jan -> 28 Feb). */
export function addMonths(time: number, months: number): number {
  const d = new Date(time);
  return dateOnDay(d.getFullYear(), d.getMonth() + months, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
}
