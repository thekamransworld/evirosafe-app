// Exposure hours come from the Man-Hours log and from nowhere else: no estimates (workers x average hours). A rate
// computed from invented hours is an invented statistic. Pure: no Firebase, no React.

export interface HoursEntry {
  log_date?: string;
  hours_worked?: unknown;
  contractor_hours?: unknown;
  headcount?: unknown;
  project_id?: string;
}

/** A usable number of hours: finite and positive, from a number or a numeric string; anything else is 0. */
const hours = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** The day of an entry as YYYY-MM-DD, or '' if it has no usable date. Compared as text, so no time zone is involved. */
const dayOf = (e: HoursEntry): string => (/^\d{4}-\d{2}-\d{2}/.test(String(e.log_date ?? '')) ? String(e.log_date).slice(0, 10) : '');

/** YYYY-MM-DD of a date in the computer's own calendar (the screens build their periods from local dates). */
export const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** What one entry adds: the company's own hours and the contractors'. */
export const entryHours = (e: HoursEntry): number => hours(e.hours_worked) + hours(e.contractor_hours);

const inProject = (e: HoursEntry, projectId?: string) => !projectId || projectId === 'all' || e.project_id === projectId;

export interface HoursTotal {
  /** Hours logged in the period. 0 means nothing was logged. */
  hours: number;
  /** How many log entries counted. */
  entries: number;
  /** The headcount of the latest entry in the period (0 if none). Shown for information; no rate uses it. */
  workers: number;
}

/** Hours logged from one day to another, both included. */
export function hoursInPeriod(entries: HoursEntry[] | null | undefined, from: Date, to: Date, projectId?: string): HoursTotal {
  const a = dayKey(from), b = dayKey(to);
  let total = 0, count = 0, latestDay = '', workers = 0;
  for (const e of entries ?? []) {
    const day = dayOf(e);
    if (!day || day < a || day > b || !inProject(e, projectId)) continue;
    const h = entryHours(e);
    if (h <= 0) continue;
    total += h; count++;
    if (day >= latestDay) { latestDay = day; workers = hours(e.headcount); }
  }
  return { hours: total, entries: count, workers };
}

/** Everything logged so far, for one project or (no id) for all of them. */
export const hoursSoFar = (entries: HoursEntry[] | null | undefined, projectId?: string): HoursTotal =>
  hoursInPeriod(entries, new Date(1970, 0, 1), new Date(9999, 11, 31), projectId);

/** Hours logged in each month of a year, January first. A month with nothing logged is null, not 0. */
export function monthlyHours(entries: HoursEntry[] | null | undefined, year: number, projectId?: string): Array<number | null> {
  const sums: Array<number | null> = Array(12).fill(null);
  for (const e of entries ?? []) {
    const day = dayOf(e);
    if (!day || Number(day.slice(0, 4)) !== year || !inProject(e, projectId)) continue;
    const h = entryHours(e);
    if (h <= 0) continue;
    const m = Number(day.slice(5, 7)) - 1;
    if (m < 0 || m > 11) continue;
    sums[m] = (sums[m] ?? 0) + h;
  }
  return sums;
}
