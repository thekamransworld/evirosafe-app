// Dates in the local calendar. Run in four time zones (UTC, Riyadh, New York, Auckland): the UTC version of "today" is wrong in each
// of the last three at some hour of the day, so every case below is one the old code got wrong somewhere.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { addDays, localDateISO, localDatePlus, localDateTimeISO, localMonthISO } from '../src/lib/localDate';
import { wizardToContent } from '../src/lib/incidents/wizard';

const justAfterMidnight = new Date(2026, 2, 5, 0, 30);    // 5 March, 00:30 on the wall: the UTC date is the 4th in Riyadh and Auckland
const justBeforeMidnight = new Date(2026, 2, 5, 23, 30);  // 5 March, 23:30 on the wall: the UTC date is the 6th in New York

test('localDateISO is the date on the wall, whichever time zone the device is in', () => {
  assert.equal(localDateISO(justAfterMidnight), '2026-03-05');
  assert.equal(localDateISO(justBeforeMidnight), '2026-03-05');
  assert.equal(localDateISO(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
  assert.equal(localDateISO(new Date(2026, 0, 1, 0, 0)), '2026-01-01');
  assert.match(localDateISO(), /^\d{4}-\d{2}-\d{2}$/);
});

test('localMonthISO: the first minutes of a month belong to that month', () => {
  assert.equal(localMonthISO(new Date(2026, 3, 1, 0, 30)), '2026-04');
  assert.equal(localMonthISO(new Date(2026, 2, 31, 23, 30)), '2026-03');
});

test('localDateTimeISO is what a datetime-local input wants: the local date and time', () => {
  assert.equal(localDateTimeISO(justAfterMidnight), '2026-03-05T00:30');
  assert.equal(localDateTimeISO(justBeforeMidnight), '2026-03-05T23:30');
});

test('localDatePlus counts calendar days from the local today, also across a clock change', () => {
  assert.equal(localDatePlus(1, justBeforeMidnight), '2026-03-06');
  assert.equal(localDatePlus(0, justAfterMidnight), '2026-03-05');
  assert.equal(localDatePlus(90, justAfterMidnight), '2026-06-03');
  assert.equal(localDatePlus(365, new Date(2026, 0, 1, 0, 30)), '2027-01-01');
  assert.equal(localDatePlus(-1, justAfterMidnight), '2026-03-04');
  assert.equal(localDatePlus(2, new Date(2026, 2, 7, 23, 30)), '2026-03-09', 'New York changes its clocks on 8 March: 48 hours later is the 10th, two calendar days later is the 9th');
});

test('addDays: calendar arithmetic on a date, the same everywhere; nothing for a bad date', () => {
  assert.equal(addDays('2026-03-05', 90), '2026-06-03');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-03-05', 0), '2026-03-05');
  assert.equal(addDays('2026-03-05', -5), '2026-02-28');
  assert.equal(addDays('', 90), '', 'an emptied date field used to crash the PPE form');
  assert.equal(addDays('not a date', 90), '');
  assert.equal(addDays('2026-03-05', Number.NaN), '');
});

test('the incident wizard dates an incident that has no date on the local day', () => {
  mock.timers.enable({ apis: ['Date'], now: justAfterMidnight });
  try {
    const content = wizardToContent({ incident_type: 'Fire', severity: 2 });
    assert.match(String(content.occurred_at), /^2026-03-05T/);
  } finally { mock.timers.reset(); }
});

// ─── no screen takes the day from the UTC date ─────────────────────────────

const ROOT = process.cwd();
const sources = (dir: string): string[] => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
});
const rel = (p: string) => p.slice(ROOT.length + 1).split(sep).join('/');
const UTC_DAY = /toISOString\(\)\s*\.\s*(split\('T'\)\[0\]|slice\(0,\s*(7|10|16)\)|substring\(0,\s*(7|10|16)\))/;
/** Where the UTC date is wanted on purpose, with the reason. */
const ALLOWED = new Map([['src/lib/certificationAlerts.ts', 'a per-day de-duplication key for alerts: only a label, and changing it would send every alert once more']]);

function utcDayUses(): string[] {
  const found: string[] = [];
  for (const file of sources(join(ROOT, 'src'))) {
    const r = rel(file);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!UTC_DAY.test(line) || ALLOWED.has(r)) return;
      if (/getTimezoneOffset/.test(lines.slice(Math.max(0, i - 3), i + 1).join('\n'))) return; // already shifted to local time first
      found.push(`${r}:${i + 1}`);
    });
  }
  return found;
}

test('no screen takes "today", a month or a date-time input value from the UTC date (use lib/localDate.ts)', () => {
  assert.deepEqual(utcDayUses(), []);
});

test('the allowed UTC uses are still there (no stale entry)', () => {
  for (const [file] of ALLOWED) assert.ok(UTC_DAY.test(readFileSync(join(ROOT, file), 'utf8')), `${file} no longer cuts a UTC date: take it off the list`);
});
