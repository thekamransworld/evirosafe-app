// Calendar dates the way the person looking at the screen counts them. `toISOString()` gives the UTC date: from 00:00 to 03:00 in
// Riyadh it is still yesterday's, so a form defaulted from it offers yesterday, and a date input limited to it refuses today.
// Use these for "today", "next month" and the date in a file name; leave `toISOString()` for instants that are stored.
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** YYYY-MM-DD of `d` in the local time zone (default: now). */
export const localDateISO = (d: Date = new Date()): string => `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** YYYY-MM-DDTHH:mm of `d` in the local time zone (what an <input type="datetime-local"> wants). */
export const localDateTimeISO = (d: Date = new Date()): string => `${localDateISO(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** YYYY-MM of `d` in the local time zone (default: now). */
export const localMonthISO = (d: Date = new Date()): string => localDateISO(d).slice(0, 7);

/** The local date `days` calendar days from today (negative: ago). Counted in calendar days, so a clock change cannot move it. */
export const localDatePlus = (days: number, from: Date = new Date()): string =>
  localDateISO(new Date(from.getFullYear(), from.getMonth(), from.getDate() + days));

/** A YYYY-MM-DD date plus whole days, as a YYYY-MM-DD date. Pure calendar arithmetic, the same in every time zone; '' when `date` is not a date. */
export const addDays = (date: string, days: number): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? '').trim());
  if (!m || !Number.isFinite(days)) return '';
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Math.trunc(days)));
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};
