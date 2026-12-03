// The injury-rate calculations: which report counts as what, hours from the Man-Hours log only, rates that are "not
// available" instead of a made-up zero, and the generated documentation. Includes the bugs this replaced: types
// matched by names the app never produces (so no injury was ever counted), hours estimated from a head count, and a
// dashboard that used the employee count as the total hours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

import * as K from '../src/lib/kpiCalculations';
import { buildIncidentPyramid, buildMonthlyTrend, calcRate, calculateKpiSnapshot, classify, isoToOsha, oshaToIso, KPI_CLASSES } from '../src/lib/kpiCalculations';
import { dayKey, entryHours, hoursInPeriod, monthlyHours } from '../src/lib/manHours';
import { REPORT_TYPES } from '../src/lib/incidents/model';
// @ts-ignore (plain .mjs, no types)
import { buildKpiDoc } from '../scripts/kpi-docs-lib.mjs';

let seq = 0;
const rep = (type: string, over: Record<string, unknown> = {}): any => ({ id: `r${++seq}`, type, status: 'submitted', occurred_at: '2026-05-10T09:00', ...over });
const many = (n: number, type: string, over: Record<string, unknown> = {}) => Array.from({ length: n }, () => rep(type, over));
const PERIOD = { from: new Date(2026, 0, 1), to: new Date(2026, 11, 31, 23, 59, 59) };
const snap = (reports: any[], hours: number, extra: Record<string, unknown> = {}) => calculateKpiSnapshot({ reports, totalManHours: hours, totalWorkers: 100, period: PERIOD, ...extra } as any);

// ─── hours: from the log only ─────────────────────────────────────────────

test('hours: one entry is the company\'s hours plus the contractors\', and nothing unusable adds to it', () => {
  assert.equal(entryHours({ hours_worked: 800, contractor_hours: 200 }), 1000);
  assert.equal(entryHours({ hours_worked: '800', contractor_hours: ' 200 ' }), 1000, 'numbers typed as text');
  for (const bad of [-5, NaN, Infinity, 'abc', '', null, undefined, {}, [], true]) assert.equal(entryHours({ hours_worked: bad, contractor_hours: 10 }), 10, `${String(bad)} adds nothing`);
  assert.equal(entryHours({}), 0);
});

test('hours: a period is whole days, both ends included, and does not depend on the time zone', () => {
  const entries = [
    { log_date: '2026-01-01', hours_worked: 100 }, { log_date: '2026-01-31', hours_worked: 10 }, { log_date: '2026-02-01', hours_worked: 1 },
    { log_date: '2025-12-31', hours_worked: 1000 },
  ];
  const jan = hoursInPeriod(entries, new Date(2026, 0, 1), new Date(2026, 0, 31));
  assert.equal(jan.hours, 110); assert.equal(jan.entries, 2);
  assert.equal(hoursInPeriod(entries, new Date(2026, 0, 31, 23, 59), new Date(2026, 1, 1, 0, 1)).hours, 11, 'time of day does not matter');
  assert.equal(dayKey(new Date(2026, 8, 5)), '2026-09-05');
  assert.deepEqual(hoursInPeriod([], new Date(2026, 0, 1), new Date(2026, 11, 31)), { hours: 0, entries: 0, workers: 0 });
  assert.deepEqual(hoursInPeriod(null, new Date(2026, 0, 1), new Date(2026, 11, 31)), { hours: 0, entries: 0, workers: 0 });
});

test('hours: entries with no usable date or no hours do not count, a project can be asked for, and the latest headcount is reported', () => {
  const entries = [
    { log_date: '2026-03-01', hours_worked: 100, headcount: 10, project_id: 'a' },
    { log_date: '2026-03-02', hours_worked: 50, contractor_hours: 25, headcount: 12, project_id: 'b' },
    { log_date: '2026-03-05', hours_worked: 0, headcount: 99, project_id: 'a' },
    { log_date: 'not a date', hours_worked: 500, project_id: 'a' },
    { hours_worked: 500, project_id: 'a' },
    { log_date: '2026-03-03T10:00:00Z', hours_worked: 5, headcount: 11, project_id: 'a' },
  ];
  const all = hoursInPeriod(entries, new Date(2026, 2, 1), new Date(2026, 2, 31));
  assert.deepEqual(all, { hours: 180, entries: 4 - 1, workers: 11 });
  assert.equal(hoursInPeriod(entries, new Date(2026, 2, 1), new Date(2026, 2, 31), 'a').hours, 105);
  assert.equal(hoursInPeriod(entries, new Date(2026, 2, 1), new Date(2026, 2, 31), 'b').hours, 75);
  assert.equal(hoursInPeriod(entries, new Date(2026, 2, 1), new Date(2026, 2, 31), 'all').hours, 180);
  assert.equal(hoursInPeriod(entries, new Date(2026, 2, 1), new Date(2026, 2, 31), 'nobody').hours, 0);
});

test('hours: by month, a month with nothing logged is null and not 0', () => {
  const entries = [
    { log_date: '2026-01-10', hours_worked: 100 }, { log_date: '2026-01-20', hours_worked: 50, contractor_hours: 50 }, { log_date: '2026-03-01', hours_worked: 7 },
    { log_date: '2025-03-01', hours_worked: 999 }, { log_date: '2026-13-01', hours_worked: 999 }, { log_date: '2026-00-10', hours_worked: 999 }, { log_date: '2026-06-01', hours_worked: 0 },
    { log_date: '2026-12-31', hours_worked: 1, project_id: 'a' },
  ];
  const m = monthlyHours(entries, 2026);
  assert.equal(m.length, 12);
  assert.deepEqual(m, [200, null, 7, null, null, null, null, null, null, null, null, 1]);
  assert.equal(monthlyHours(entries, 2026, 'a')[11], 1); assert.equal(monthlyHours(entries, 2026, 'a')[0], null);
  assert.deepEqual(monthlyHours(undefined, 2026), Array(12).fill(null));
});

// ─── which report counts as what ──────────────────────────────────────────

const COUNTED: Record<string, string> = {
  'Lost Time Injury (LTI)': 'isLTI', 'Restricted Work Case (RWC)': 'isRWC', 'Medical Treatment Case (MTC)': 'isMTC', 'First Aid Case (FAC)': 'isFAC',
  'Near Miss': 'isNM', 'Unsafe Act': 'isUA', 'Unsafe Condition': 'isUC', 'Property / Asset Damage': 'isPD', 'Environmental Incident': 'isEnv',
};
const NOT_COUNTED = ['Fire Event', 'Accident', 'Incident', 'Leadership Event', 'Positive Observation'];

test('classification: every report type the app has counts as exactly one thing, or is deliberately not counted', () => {
  for (const type of REPORT_TYPES) {
    const flags = Object.entries(classify({ type })).filter(([, v]) => v).map(([k]) => k);
    if (type in COUNTED) assert.deepEqual(flags, [COUNTED[type]], type);
    else { assert.ok(NOT_COUNTED.includes(type), `${type} is neither counted nor deliberately left out: decide, and add it`); assert.deepEqual(flags, [], type); }
  }
  assert.deepEqual([...REPORT_TYPES].filter(t => !(t in COUNTED)).sort(), [...NOT_COUNTED].sort(), 'the list of types left out is exactly the one above');
  // the types the old code looked for (and the app never produces) still count, for older data
  for (const [name, flag] of [['LTI', 'isLTI'], ['Lost Time Injury', 'isLTI'], ['RWC', 'isRWC'], ['MTC', 'isMTC'], ['Medical Treatment Case', 'isMTC'], ['FAC', 'isFAC'], ['First Aid Case', 'isFAC'], ['Property Damage', 'isPD'], ['Environmental', 'isEnv']] as const) {
    assert.equal((classify(name) as any)[flag], true, name);
  }
  assert.equal(classify('First Aid Case (FAC)').isMTC, false, 'first aid is not medical treatment');
  assert.equal(classify('First Aid').isMTC, false);
  assert.deepEqual(Object.values(classify(undefined as any)).filter(Boolean), []);
  assert.deepEqual(Object.values(classify({})).filter(Boolean), []);
});

test('classification: a fatality is a report classified "Fatal", whatever its type', () => {
  for (const type of ['Accident', 'Incident', 'Lost Time Injury (LTI)', 'Near Miss', 'Fire Event']) {
    assert.equal(classify({ type, classification: 'Fatal' }).isFatal, true, type);
    assert.equal(classify({ type, classification: 'Major' }).isFatal, false, type);
    assert.equal(classify({ type }).isFatal, false, type);
  }
  assert.equal(classify('Fatality').isFatal, true, 'an older spelling');
  assert.equal(classify('Fatal').isFatal, true);
});

test('classification: the documented table is the one used', () => {
  for (const [group, types] of Object.entries(KPI_CLASSES)) {
    const flag = ({ lostTime: 'isLTI', restricted: 'isRWC', medical: 'isMTC', firstAid: 'isFAC', nearMiss: 'isNM', unsafeAct: 'isUA', unsafeCondition: 'isUC', property: 'isPD', environmental: 'isEnv' } as any)[group];
    for (const t of types) assert.equal((classify(t) as any)[flag], true, `${group}: ${t}`);
  }
});

// ─── the snapshot ─────────────────────────────────────────────────────────

test('snapshot: counts and rates for a worked example, per 1,000,000 hours', () => {
  const reports = [
    ...many(2, 'Lost Time Injury (LTI)'), rep('Accident', { classification: 'Fatal' }), ...many(1, 'Restricted Work Case (RWC)'), ...many(3, 'Medical Treatment Case (MTC)'),
    ...many(4, 'First Aid Case (FAC)'), ...many(5, 'Near Miss'), ...many(2, 'Unsafe Act'), rep('Unsafe Condition'), rep('Property / Asset Damage'), rep('Environmental Incident'), rep('Fire Event'),
    // never counted: not yet reported, withdrawn, outside the period, or with no usable date
    rep('Lost Time Injury (LTI)', { status: 'draft' }), rep('Lost Time Injury (LTI)', { status: 'cancelled' }),
    rep('Lost Time Injury (LTI)', { occurred_at: '2025-12-31T10:00' }), rep('Lost Time Injury (LTI)', { occurred_at: undefined }),
  ];
  const s = snap(reports, 500_000);
  assert.deepEqual([s.fatalities, s.lostTimeInjuries, s.restrictedWorkCases, s.medicalTreatmentCases, s.firstAidCases], [1, 3, 1, 3, 4], 'a fatality counts once, as a fatality and as a lost-time injury');
  assert.deepEqual([s.nearMisses, s.unsafeActs, s.unsafeConditions, s.propertyDamage, s.environmentalIncidents, s.totalRecordableIncidents], [5, 2, 1, 1, 1, 7]);
  assert.equal(s.hoursLogged, true); assert.equal(s.totalManHours, 500_000);
  assert.deepEqual([s.ltifr, s.trifr, s.nmfr, s.fafr, s.mtcr, s.aifr, s.dar], [6, 14, 10, 2, 6, 22, 1.6]);
  // the period is honoured at both ends
  const edges = snap([rep('Near Miss', { occurred_at: '2026-01-01T00:00' }), rep('Near Miss', { occurred_at: '2026-12-31T23:59' }), rep('Near Miss', { occurred_at: '2027-01-01T00:00' })], 1_000_000);
  assert.equal(edges.nearMisses, 2);
  // the reported date stands in when the occurrence date is missing
  assert.equal(snap([rep('Near Miss', { occurred_at: undefined, reported_at: '2026-04-01T08:00:00.000Z' })], 1_000_000).nearMisses, 1);
});

test('snapshot: with no hours logged the rates are not available (null), never 0, and the counts still show', () => {
  const reports = [...many(2, 'Lost Time Injury (LTI)'), ...many(3, 'Near Miss')];
  for (const hours of [0, -5, NaN as number, undefined as any]) {
    const s = snap(reports, hours);
    assert.equal(s.hoursLogged, false, String(hours));
    for (const k of ['ltifr', 'trifr', 'nmfr', 'sr', 'mtcr', 'fafr', 'aifr', 'dar'] as const) assert.equal(s[k], null, `${String(hours)}: ${k}`);
    assert.deepEqual([s.lostTimeInjuries, s.nearMisses], [2, 3]);
  }
  assert.equal(calcRate(3, 0), null); assert.equal(calcRate(3, -1), null); assert.equal(calcRate(3, undefined as any), null);
  assert.equal(calcRate(0, 100), 0, 'no incidents over real hours IS zero');
  assert.equal(snap([], 1000).ltifr, 0);
});

test('snapshot: the severity rate is only known when every lost-time injury has its lost days', () => {
  const none = snap([...many(2, 'Lost Time Injury (LTI)')], 500_000);
  assert.equal(none.sr, null, 'lost days are not recorded');
  const some = snap([rep('Lost Time Injury (LTI)', { details: { days_lost: 10 } }), rep('Lost Time Injury (LTI)')], 500_000);
  assert.equal(some.sr, null, 'one is missing');
  const all = snap([rep('Lost Time Injury (LTI)', { details: { days_lost: 10 } }), rep('Lost Time Injury (LTI)', { details: { lost_days: 20 } }), rep('Accident', { classification: 'Fatal', lost_days: 30 })], 500_000);
  assert.deepEqual([all.totalLostDays, all.sr], [60, 120]);
  assert.equal(snap([rep('Near Miss')], 500_000).sr, 0, 'no lost-time injuries: nothing lost');
  assert.equal(snap([rep('Lost Time Injury (LTI)')], 0).sr, null);
  assert.equal(snap([rep('Lost Time Injury (LTI)', { details: { days_lost: -3 } })], 500_000).sr, null, 'a negative figure is not a figure');
});

test('snapshot: trends compare with the previous period, and an unknown rate has no trend', () => {
  const reports = [...many(3, 'Lost Time Injury (LTI)')];
  assert.equal(snap(reports, 500_000, { previousSnapshot: { ltifr: 8 } }).trends.ltifr, 'down');
  assert.equal(snap(reports, 500_000, { previousSnapshot: { ltifr: 4 } }).trends.ltifr, 'up');
  assert.equal(snap(reports, 500_000, { previousSnapshot: { ltifr: 6 } }).trends.ltifr, 'flat');
  assert.equal(snap(reports, 500_000).trends.ltifr, 'flat', 'no previous period');
  assert.equal(snap(reports, 500_000, { previousSnapshot: { ltifr: null } }).trends.ltifr, 'flat');
  assert.equal(snap(reports, 0, { previousSnapshot: { ltifr: 8 } }).trends.ltifr, 'flat', 'no hours now');
});

test('snapshot: leading indicators are passed through, and a figure nobody supplied is "not available"', () => {
  const s = snap([], 1000, { leading: { toolboxTalksHeld: 4, inspectionsCompleted: 2, actionsOnTime: 3, actionsOverdue: 1, safeObservations: 9, trainingComplianceRate: 91 } });
  assert.deepEqual([s.toolboxTalksHeld, s.inspectionsCompleted, s.actionsOnTime, s.actionsOverdue, s.actionCompletionRate, s.safeObservations, s.trainingComplianceRate], [4, 2, 3, 1, 75, 9, 91]);
  assert.equal(snap([], 1000).trainingComplianceRate, null, 'no placeholder figure');
  assert.equal(snap([], 1000, { leading: { trainingComplianceRate: null } }).trainingComplianceRate, null);
  assert.equal(snap([], 1000, { leading: { trainingComplianceRate: 0 } }).trainingComplianceRate, 0, 'a real zero is a zero');
});

test('monthly trend: months with no hours have no rate; months with hours and no incidents are 0', () => {
  const reports = [rep('Lost Time Injury (LTI)', { occurred_at: '2026-01-15T09:00' }), ...many(2, 'Near Miss', { occurred_at: '2026-01-20T09:00' }), rep('Lost Time Injury (LTI)', { occurred_at: '2026-02-10T09:00' }),
    rep('Lost Time Injury (LTI)', { occurred_at: '2026-01-16T09:00', status: 'cancelled' }), rep('Medical Treatment Case (MTC)', { occurred_at: '2026-03-02T09:00' }), rep('Near Miss', { occurred_at: '2025-01-20T09:00' })];
  const hours = [100_000, null, 200_000, undefined, 0, 50_000];
  const t = buildMonthlyTrend(reports, 2026, hours);
  assert.equal(t.length, 12);
  assert.deepEqual([t[0].month, t[0].lti, t[0].nm, t[0].ltifr, t[0].trifr, t[0].nmfr, t[0].manHours], ['Jan 2026', 1, 2, 10, 10, 20, 100_000]);
  assert.deepEqual([t[1].lti, t[1].ltifr, t[1].trifr, t[1].nmfr, t[1].manHours], [1, null, null, null, 0], 'February has an injury and no hours: no rate');
  assert.deepEqual([t[2].ltifr, t[2].trifr, t[2].nmfr], [0, 5, 0], 'March has hours and one medical case, no lost time');
  assert.deepEqual([t[3].ltifr, t[4].ltifr, t[5].ltifr], [null, null, 0]);
  assert.deepEqual(t.slice(6).map(p => p.ltifr), Array(6).fill(null));
});

test('pyramid: counts by severity, drafts and cancelled reports left out', () => {
  const p = buildIncidentPyramid([rep('Accident', { classification: 'Fatal' }), ...many(2, 'Lost Time Injury (LTI)'), rep('Restricted Work Case (RWC)'), ...many(2, 'Medical Treatment Case (MTC)'),
    ...many(3, 'First Aid Case (FAC)'), ...many(4, 'Near Miss'), rep('Unsafe Act'), rep('Unsafe Condition'), rep('Lost Time Injury (LTI)', { status: 'cancelled' }), rep('Near Miss', { status: 'draft' })]);
  assert.deepEqual(p, { fatalities: 1, lti: 2, rwc: 1, mtc: 2, fac: 3, nearMiss: 4, unsafeActsConditions: 2 });
});

test('rates: the conversion to the OSHA scale and back, and rounding', () => {
  assert.equal(isoToOsha(10), 2); assert.equal(oshaToIso(2), 10); assert.equal(oshaToIso(isoToOsha(7.5)), 7.5);
  assert.equal(calcRate(1, 3), 333333.33, 'two decimals');
  assert.equal(calcRate(1, 1_000_000, 200_000), 0.2);
  assert.equal(K.EXPOSURE_BASE_ISO, 1_000_000); assert.equal(K.EXPOSURE_BASE_OSHA, 200_000);
});

// ─── no estimates, anywhere ───────────────────────────────────────────────

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(f => { const p = join(dir, f); return statSync(p).isDirectory() ? sourceFiles(p) : /\.(ts|tsx)$/.test(f) ? [p] : []; });
}

test('guard: no screen estimates man-hours from a head count, or uses the employee count as hours', () => {
  const bad: string[] = [];
  for (const f of sourceFiles(resolve(process.cwd(), 'src'))) {
    const text = readFileSync(f, 'utf8');
    for (const re of [/\*\s*176\b/, /\*\s*160\b/, /employee_count\s*\?\?\s*50/, /avgHoursPerWorker/, /totalManHours:\s*\(activeOrg/]) if (re.test(text)) bad.push(`${f.replace(process.cwd(), '')}: ${re}`);
  }
  assert.deepEqual(bad, [], 'hours come from the Man-Hours log only');
  // and the screens that show rates ask the log for them
  for (const f of ['src/components/dashboard/DragDropDashboard.tsx', 'src/components/kpi/KpiDashboard.tsx', 'src/components/HseStatistics.tsx', 'src/components/export/DataExportHub.tsx']) {
    const text = readFileSync(resolve(process.cwd(), f), 'utf8');
    assert.ok(text.includes('hoursInPeriod(') && text.includes('manHoursEntries'), `${f} takes its hours from the log`);
  }
  // an unavailable rate is never exported as 0
  const exp = readFileSync(resolve(process.cwd(), 'src/lib/exportUtils.ts'), 'utf8');
  assert.ok(!/snapshot\.(ltifr|trifr|nmfr|sr)\?\.toFixed\(2\) \?\? '0'/.test(exp), 'the KPI PDF does not turn a missing rate into 0');
});

test('docs: docs/KPI_SYSTEM.md is what the module generates', () => {
  const want = buildKpiDoc(K) + '\n';
  const have = readFileSync(resolve(process.cwd(), 'docs/KPI_SYSTEM.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(have, want, 'docs/KPI_SYSTEM.md is out of date: run npm run gen:docs');
  for (const t of Object.values(COUNTED).length ? Object.keys(COUNTED) : []) assert.ok(want.includes(`\`${t}\``), `${t} is documented`);
  assert.ok(want.includes('## Defaults to confirm') && want.includes('not available'));
  assert.ok(!/@[a-z0-9-]+\.[a-z]/i.test(want), 'no email address in the documentation');
});
