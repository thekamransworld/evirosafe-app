// How the screens outside the inspections module read records, now that the collection holds old and numbered ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { closedInspections, conductedCount, countable, exportRow, inspectionCompletion, inspectionsInMonth, timelineEntry, toMs } from '../src/lib/inspections/compat';

const ts = (ms: number) => ({ toMillis: () => ms });
const T = Date.UTC(2026, 10, 15, 12); // 15 November 2026
const oldRec = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, status, type: 'Safety', project_id: 'p', created_at: '2026-11-15T12:00:00.000Z', ...extra });
const num = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, number: `INS-2026-${id}`, kind: 'inspection', status, title: 'Walk', project_id: 'p', conductor_id: 'u1', created_at: ts(T), ...extra });

test('times arrive as Timestamps, Dates, text or numbers; anything else is no time', () => {
  assert.equal(toMs(ts(5)), 5);
  assert.equal(toMs(new Date(7)), 7);
  assert.equal(toMs('2026-11-15T12:00:00.000Z'), T);
  assert.equal(toMs(9), 9);
  assert.equal(toMs({ seconds: 2 }), 2000);
  for (const bad of [null, undefined, '', 'not a date', {}, NaN]) assert.equal(toMs(bad), null);
});

test('an old record that the upgrade copied is not counted twice', () => {
  const list = [oldRec('a', 'Closed'), oldRec('b', 'Closed'), num('x', 'closed', { legacy_id: 'a' })];
  assert.deepEqual(countable(list).map(r => r.id), ['x', 'b']);
  assert.deepEqual(countable(undefined as never), []);
});

test('KPI: closed inspections only. Old ones as before (Closed), audits and quick checks are not inspections', () => {
  const list = [oldRec('a', 'Closed'), oldRec('c', 'Approved'), num('x', 'closed', { legacy_id: 'a' }), num('y', 'closed', { kind: 'audit' }), num('z', 'closed', { kind: 'quick' }), num('w', 'submitted')];
  assert.equal(closedInspections(list), 1);
  assert.equal(closedInspections([oldRec('a', 'Closed'), oldRec('b', 'Closed')]), 2, 'before the upgrade nothing changes');
});

test('statistics: done out of all that count; cancelled is not a missed inspection', () => {
  const list = [oldRec('a', 'Approved'), oldRec('b', 'Draft'), num('c', 'closed'), num('d', 'in_progress'), num('e', 'cancelled'), num('f', 'closed', { kind: 'audit' })];
  assert.deepEqual(inspectionCompletion(list), { done: 2, total: 4 });
  assert.deepEqual(inspectionCompletion([]), { done: 0, total: 0 });
});

// Mid-month on purpose: midnight UTC on the 1st is still the 30th of the month before in New York.
test('statistics: inspections created in a month, old (text) and numbered (Timestamp) alike', () => {
  const list = [oldRec('a', 'Closed'), num('b', 'closed'), num('c', 'cancelled'), num('d', 'closed', { kind: 'audit' }), num('e', 'closed', { created_at: ts(Date.UTC(2026, 9, 15, 12)) }), oldRec('f', 'Closed', { created_at: undefined })];
  assert.equal(inspectionsInMonth(list, 10, 2026), 2);
  assert.equal(inspectionsInMonth(list, 9, 2026), 1);
  assert.equal(inspectionsInMonth(list, 10, 2025), 0);
});

test('profile: what a person carried out. A numbered record counts once it is handed in', () => {
  const list = [oldRec('a', 'Closed', { conducted_by_id: 'u1' }), num('b', 'closed'), num('c', 'submitted'), num('d', 'in_progress'), num('e', 'closed', { conductor_id: 'u2' }), num('f', 'closed', { kind: 'audit' })];
  assert.equal(conductedCount(list, 'u1'), 3);
  assert.equal(conductedCount(list, 'u2'), 1);
  assert.equal(conductedCount(list, 'nobody'), 0);
});

test('export: one row per record with the number, kind, stage and score a numbered record has', () => {
  const row = exportRow(num('7', 'closed', { kind: 'audit', score: { percent: 82 } }));
  assert.deepEqual(row, { id: '7', number: 'INS-2026-7', kind: 'Audit', title: 'Walk', status: 'Closed', created_at: new Date(T).toISOString(), project_id: 'p', score: 82 });
  const legacy = exportRow(oldRec('o', 'Completed', { title: 'Old walk', created_at: undefined }));
  assert.deepEqual([legacy.number, legacy.kind, legacy.status, legacy.created_at, legacy.score], ['', 'Inspection', 'Completed', '', '']);
  assert.equal(exportRow(num('8', 'closed', { score: null })).score, '', 'no score is not a score of zero');
});

test('project timeline: the old text is kept; a numbered record says its number, kind and stage', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const o = timelineEntry(oldRec('a', 'Completed', { overall_comments: 'All fine', schedule_at: '2026-10-01T00:00:00Z', person_responsible_id: 'u9' }), now);
  assert.deepEqual([o.title, o.description, o.timestamp, o.status, o.responsibleId], ['Safety Inspection', 'All fine', '2026-10-01T00:00:00Z', 'Completed', 'u9']);
  const n = timelineEntry(num('3', 'closed', { last_transition_at: ts(T) }), now);
  assert.deepEqual([n.title, n.description, n.timestamp, n.status, n.responsibleId], ['INS-2026-3 Walk', 'Inspection: Closed', new Date(T).toISOString(), 'completed', 'u1']);
  const open = timelineEntry(num('4', 'in_progress', { last_transition_at: undefined, created_at: undefined }), now);
  assert.deepEqual([open.timestamp, open.status], [now.toISOString(), 'in progress']);
});
