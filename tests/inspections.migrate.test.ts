// The move of old inspections, audits and checklist runs into numbered records: the planner (what each old record becomes
// and what is lost on the way), the builder (the exact document), the orchestration against an in-memory database (dry run,
// apply, run again, resume after a failure), and that the copies work under the generated rules once those are live.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fake } from './helpers/fakeFirestore';
import { Ts } from './helpers/rulesSim';
import { PEOPLE, T0, actorOf, newInspWorld, MIN } from './helpers/inspectionFixtures';
import { AUDIT_STAGE, INSPECTION_STAGE, RUN_STAGE, buildMigrated, planMigration, targetIdOf } from '../src/lib/inspections/migrate';
import { counterDocId } from '../src/lib/inspections/model';
import { OVERRIDERS } from '../src/lib/shared/roles';
import { parseArgs, migrateTransaction, runMigration } from '../scripts/upgrade-inspections-lib.mjs';
import { performInspectionStep, saveInspection } from '../src/services/inspectionsService';

const NOW = Date.UTC(2026, 10, 20, 9, 0, 0);
const people = [{ id: 'conductor', name: 'Site Super' }, { id: 'rev', name: 'Rev Officer' }, { id: 'w', name: 'Wally Worker' }];
const templates = { tpl1: { title: 'Site walk', items: [{ id: 'i1', text: { en: 'Housekeeping' } }, { id: 'i2', text: { en: 'Edge protection' } }, { id: 'i3', text: { en: 'Cables' } }] } };
const importer = { id: 'adm', name: 'The Admin', role: 'ADMIN', org_id: 'org1' } as any;

const oldInsp = (over: Record<string, unknown> = {}) => ({
  id: 'oi1', org_id: 'org1', project_id: 'proj', title: 'Level 2 walk', type: 'Safety', status: 'Closed',
  person_responsible_id: 'conductor', checklist_template_id: 'tpl1', schedule_at: '2026-03-04T08:00:00.000Z', created_at: '2026-03-01T09:00:00.000Z',
  passed_item_ids: ['i1', 'i2'], location_area: 'Level 2',
  findings: [{
    id: 'fx1', checklist_item_id: 'i3', description: 'Cable across the walkway', risk_level: 'high', category: 'Unsafe Condition',
    evidence_urls: ['https://res.example.test/a.jpg', 'https://source.unsplash.com/random/800x600', 'http://insecure.example.test/b.jpg'],
    corrective_action_required: true, responsible_person_id: 'rev', due_date: '2026-03-10T00:00:00.000Z', status: 'open',
  }],
  ...over,
});
const oldAudit = (over: Record<string, unknown> = {}) => ({
  id: 'oa1', org_id: 'org1', audit_number: 'AUD-2026-4821', type: 'Internal', title: 'Q1 audit', conducted_by: 'Rev Officer', conducted_at: '2026-02-10T08:00:00.000Z',
  location: 'Main office', status: 'completed', overall_score: 66, observations: 'Mostly fine', recommendations: 'Display the permit board',
  items: [
    { id: 'a1', category: 'Documents', question: 'Permits displayed?', response: 'yes', finding: '', action_required: false, score: 1, max_score: 1 },
    { id: 'a2', category: 'Documents', question: 'Induction records kept?', response: 'no', finding: 'No induction register', action_required: true, score: 0, max_score: 1 },
    { id: 'a3', category: 'Site', question: 'Signage in place?', response: 'partial', finding: 'Some missing', action_required: true, score: 0.5, max_score: 1 },
    { id: 'a4', category: 'Site', question: 'Hot work today?', response: 'na', finding: '', action_required: false, score: 0, max_score: 0 },
    { id: 'a5', category: 'Site', question: 'Fire points clear?', response: null, finding: '', action_required: false, score: 0, max_score: 1 },
  ],
  ...over,
});
const oldRun = (over: Record<string, unknown> = {}) => ({
  id: 'or1', org_id: 'org1', project_id: 'proj', template_id: 'tpl1', executed_by_id: 'w', executed_at: '2026-04-01T10:00:00.000Z', status: 'completed', score: 100,
  results: [{ item_id: 'i1', result: 'na' }, { item_id: 'i2', result: 'na' }, { item_id: 'i3', result: 'na' }],
  ...over,
});
const plan = (over: Record<string, unknown> = {}) => planMigration({ inspections: [], audits: [], runs: [], existingIds: [], templates, people, now: NOW, ...over } as any);
const one = (over: Record<string, unknown>) => { const p = plan(over); assert.equal(p.toCreate.length, 1, JSON.stringify(p.skipped)); return p.toCreate[0]; };
const warns = (c: { warnings: string[] }) => c.warnings.join(' | ');

// ─── the status table ─────────────────────────────────────────────────────

test('the twelve old inspection statuses each go somewhere, and the table follows the real type', () => {
  const plain: Record<string, string> = {
    Draft: 'scheduled', Scheduled: 'scheduled', Overdue: 'scheduled', Ongoing: 'in_progress', 'In Progress': 'in_progress',
    Submitted: 'submitted', 'Under Review': 'submitted', 'Pending Review': 'submitted', Completed: 'closed', Approved: 'closed', Closed: 'closed', Archived: 'closed',
  };
  assert.deepEqual(INSPECTION_STAGE, plain);
  const types = readFileSync(resolve(process.cwd(), 'src/types.ts'), 'utf8');
  const decl = /export type InspectionStatus\s*=([^;]+);/.exec(types);
  assert.ok(decl, 'InspectionStatus is not declared in src/types.ts any more');
  const union = [...(decl as RegExpExecArray)[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort();
  assert.deepEqual(union, Object.keys(plain).sort(), 'a status was added to or removed from the old type: say where it goes');
  // the table in docs/INSPECTIONS_SYSTEM.md says the same
  const doc = readFileSync(resolve(process.cwd(), 'docs/INSPECTIONS_SYSTEM.md'), 'utf8');
  const rows = doc.split('\n').filter(l => l.startsWith('| ') && !l.startsWith('| ---') && !l.startsWith('| Old status'));
  for (const [oldStatus, stage] of Object.entries(plain)) {
    const row = rows.find(r => r.split('|')[1].split(',').map(x => x.trim()).includes(oldStatus));
    assert.ok(row && row.split('|')[2].includes('`' + stage + '`'), `the document says something else about ${oldStatus}`);
  }
  assert.deepEqual(AUDIT_STAGE, { in_progress: 'in_progress', completed: 'closed', cancelled: 'cancelled' });
  assert.deepEqual(RUN_STAGE, { in_progress: 'in_progress', completed: 'closed' });
  for (const [old, stage] of Object.entries(plain)) assert.equal(one({ inspections: [oldInsp({ status: old })] }).stage, stage, old);
  const odd = plan({ inspections: [oldInsp({ status: 'Frozen' }), oldInsp({ id: '' })] });
  assert.equal(odd.toCreate.length, 0);
  assert.deepEqual(odd.skipped.map(s => s.reason), ['status "Frozen" is not one the new system knows', 'no id']);
});

// ─── the planner ──────────────────────────────────────────────────────────

test('an old inspection: the checklist from its template, answers from what passed and failed, the finding carried over', () => {
  const c = one({ inspections: [oldInsp()] });
  const d = c.draft as any;
  assert.deepEqual([c.kind, c.stage, c.legacyStatus, c.targetId, c.ref], ['inspection', 'closed', 'Closed', 'mig_i_oi1', 'inspections/oi1']);
  assert.deepEqual(d.items, [{ id: 'i1', text: 'Housekeeping' }, { id: 'i2', text: 'Edge protection' }, { id: 'i3', text: 'Cables' }]);
  assert.deepEqual(d.answers, { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'fail' } });
  assert.deepEqual([d.title, d.project_id, d.conductor_id, d.due_date, d.location, d.template], ['Level 2 walk', 'proj', 'conductor', '2026-03-04', { text: 'Level 2' }, { id: 'tpl1' }]);
  assert.equal(d.findings.length, 1);
  assert.deepEqual(d.findings[0], {
    id: 'fx1', item_id: 'i3', description: 'Cable across the walkway', risk: 'High', owner_id: 'rev', due_date: '2026-03-10',
    evidence: [{ url: 'https://res.example.test/a.jpg' }], legacy_status: 'open',
  });
  assert.match(warns(c), /2 photo link\(s\) were dropped/);
  assert.match(warns(c), /1 finding\(s\) have no corrective action/);
  assert.equal(d.legacy.type, 'Safety');
});

test('an old inspection with a missing template, an unknown person, dotted ids and no project says so', () => {
  const c = one({ inspections: [oldInsp({ id: 'oi2', checklist_template_id: 'gone', person_responsible_id: 'nobody', project_id: '', schedule_at: 'later', passed_item_ids: ['a.b', 'c'], findings: [{ id: 'f.1', checklist_item_id: 'x/y', description: 'Loose rail', risk_level: '', responsible_person_id: 'Rev Officer', due_date: 'soon' }] })] });
  const d = c.draft as any;
  assert.deepEqual(d.items.map((i: any) => i.id), ['a_b', 'c', 'x_y'], 'ids that would break a dotted path are cleaned everywhere');
  assert.equal(d.items[0].text, 'Checklist item a_b');
  assert.deepEqual(Object.keys(d.answers).sort(), ['a_b', 'c', 'x_y']);
  assert.equal(d.findings[0].id, 'f_1');
  assert.equal(d.findings[0].item_id, 'x_y');
  assert.equal(d.findings[0].risk, 'Medium', 'no risk recorded: Medium');
  assert.equal(d.findings[0].owner_id, 'rev', 'a person named by name is found when exactly one matches');
  assert.equal(d.findings[0].due_date, '');
  assert.equal(d.conductor_id, undefined);
  assert.equal(d.project_id, undefined);
  const w = warns(c);
  for (const re of [/text of the checklist items is not available/, /no responsible person is recorded/, /no project/, /no risk level/, /no valid scheduled date/]) assert.match(w, re);
});

test('an old audit: yes, no, partial, not applicable and unanswered; its random number kept as legacy_number; no project', () => {
  const c = one({ audits: [oldAudit()] });
  const d = c.draft as any;
  assert.deepEqual([c.kind, c.stage, c.legacyNumber, c.targetId], ['audit', 'closed', 'AUD-2026-4821', 'mig_a_oa1']);
  assert.deepEqual(d.answers, { a1: { value: 'pass' }, a2: { value: 'fail', note: 'No induction register' }, a3: { value: 'partial', note: 'Some missing' }, a4: { value: 'na' } });
  assert.deepEqual(d.items[1], { id: 'a2', text: 'Induction records kept?', section: 'Documents' });
  assert.deepEqual(d.findings.map((f: any) => [f.item_id, f.description, f.owner_id]), [['a2', 'No induction register', 'rev'], ['a3', 'Some missing', 'rev']]);
  assert.equal(d.conductor_id, 'rev', 'the auditor was named by name');
  assert.deepEqual([d.project_id, d.location, d.legacy.overall_score, d.scope], [undefined, { text: 'Main office' }, 66, 'Mostly fine']);
  assert.match(warns(c), /audits never had a project/);
  assert.equal(one({ audits: [oldAudit({ status: 'in_progress' })] }).stage, 'in_progress');
  assert.equal(one({ audits: [oldAudit({ status: 'cancelled' })] }).stage, 'cancelled');
});

test('an old checklist run: a blank run is not scored, whatever 100% the old screen stored', () => {
  const blank = one({ runs: [oldRun()] });
  assert.deepEqual([blank.kind, blank.stage, (blank.draft as any).legacy.not_scored, (blank.draft as any).legacy.stored_score], ['quick', 'closed', true, 100]);
  assert.match(warns(blank), /not scored: every item is "not applicable" \(the old system stored 100%, which meant nothing\)/);
  assert.equal((blank.draft as any).title, 'Site walk');
  const b = buildMigrated(blank, { orgId: 'org1', importer, year: 2026, n: 1, now: NOW }).inspection as any;
  assert.equal(b.score.percent, null, 'the new score of an all-n/a run is nothing, not 100');

  const real = one({ runs: [oldRun({ id: 'or2', results: [{ item_id: 'i1', result: 'pass' }, { item_id: 'i2', result: 'pass' }, { item_id: 'i3', result: 'fail', remarks: 'Bins overflowing', evidence_urls: ['https://source.unsplash.com/x'] }], score: 67 })] });
  const d = real.draft as any;
  assert.deepEqual(d.answers.i3, { value: 'fail', note: 'Bins overflowing' });
  assert.equal(d.findings.length, 1);
  assert.equal(d.findings[0].description, 'Bins overflowing');
  assert.equal(d.findings[0].evidence, undefined, 'the stock photo is dropped');
  assert.equal(d.legacy.not_scored, undefined);
  const r = buildMigrated(real, { orgId: 'org1', importer, year: 2026, n: 1, now: NOW }).inspection as any;
  assert.deepEqual([r.score.percent, r.score.passed, r.score.failed], [66.7, 2, 1]);
  const half = one({ runs: [oldRun({ id: 'or3', results: [{ item_id: 'i1', result: 'pass' }] })] });
  assert.equal((half.draft as any).legacy.not_scored, true, 'two items never answered: not scored either');
  assert.equal(one({ runs: [oldRun({ status: 'in_progress' })] }).stage, 'in_progress');
});

test('planning: copies already made are skipped, numbered records are left alone, the oldest are numbered first, counts and moves are reported', () => {
  const p = plan({
    inspections: [oldInsp({ id: 'oi9', created_at: '2026-01-01T00:00:00.000Z' }), oldInsp({ id: 'oi1' }), oldInsp({ id: 'oi5', created_at: '' , schedule_at: '' }), oldInsp({ id: 'n1', number: 'INS-2026-0001' })],
    audits: [oldAudit()], runs: [oldRun()], existingIds: [targetIdOf('inspections', 'oi1'), 'mig_zzz'],
  });
  assert.equal(p.alreadyCopied, 1);
  assert.deepEqual(p.toCreate.map(c => c.legacyId), ['oi9', 'oa1', 'or1', 'oi5'], 'oldest first (an undated one last)');
  assert.deepEqual(p.counts, { inspection: 2, audit: 1, quick: 1 });
  assert.equal(p.moves['inspections: Closed -> closed'], 2);
  assert.equal(p.moves['audits: completed -> closed'], 1);
  assert.ok(p.warnings.length > 3 && p.warnings.every(w => w.ref && w.warning));
  const again = plan({ inspections: [oldInsp()], existingIds: [targetIdOf('inspections', 'oi1')] });
  assert.deepEqual([again.toCreate.length, again.alreadyCopied], [0, 1]);
});

// ─── the builder ──────────────────────────────────────────────────────────

const hasUndefined = (v: unknown): boolean => v === undefined || (Array.isArray(v) ? v.some(hasUndefined) : !!v && typeof v === 'object' && !(v as any).__sentinel && Object.values(v as object).some(hasUndefined));

test('buildMigrated: the numbered copy, with the old dates, the old status and the importer in its history', () => {
  const c = one({ inspections: [oldInsp()] });
  const { inspection: r, counter } = buildMigrated(c, { orgId: 'org1', importer, year: 2026, n: 7, now: NOW }) as any;
  assert.deepEqual(counter, { org_id: 'org1', year: 2026, value: 7 });
  assert.deepEqual([r.number, r.inspection_year, r.status, r.org_id, r.kind], ['INS-2026-0007', 2026, 'closed', 'org1', 'inspection']);
  assert.deepEqual([r.conductor_id, r.creator_id], ['conductor', 'conductor']);
  assert.deepEqual([r.legacy_id, r.legacy_status, r.legacy_source, r.migrated_by], ['oi1', 'Closed', 'inspections', 'adm']);
  assert.equal(r.history.length, 1);
  assert.deepEqual([r.history[0].action, r.history[0].stage, r.history[0].user_id, r.history[0].role], ['migrate', 'closed', 'adm', 'ADMIN']);
  assert.match(r.history[0].note, /inspections\/oi1.*"Closed"/);
  assert.deepEqual(r.stage_times.closed, { __sentinel: 'timestamp', ms: Date.parse('2026-03-04T08:00:00.000Z') });
  assert.deepEqual(r.created_at, { __sentinel: 'timestamp', ms: Date.parse('2026-03-01T09:00:00.000Z') });
  assert.deepEqual([r.updated_at, r.migrated_at], [{ __sentinel: 'serverTimestamp' }, { __sentinel: 'serverTimestamp' }]);
  assert.deepEqual([r.submission.by, r.closure.by], ['conductor', 'adm']);
  assert.deepEqual([r.score.items, r.score.passed, r.score.failed, r.score.percent], [3, 2, 1, 66.7]);
  assert.equal(hasUndefined(r), false, 'Firestore refuses undefined values');
  const sched = buildMigrated(one({ inspections: [oldInsp({ status: 'Scheduled' })] }), { orgId: 'org1', importer, year: 2026, n: 1, now: NOW }).inspection as any;
  assert.deepEqual([sched.status, sched.score, sched.submission, sched.closure, sched.due_date], ['scheduled', undefined, undefined, undefined, '2026-03-04']);
  const lonely = buildMigrated(one({ inspections: [oldInsp({ person_responsible_id: '', created_at: '', schedule_at: '' })] }), { orgId: 'org1', importer, year: 2026, n: 1, now: NOW }).inspection as any;
  assert.deepEqual([lonely.conductor_id, lonely.created_at], ['adm', { __sentinel: 'timestamp', ms: NOW }], 'no conductor: the importer; no date: now');
  const audit = buildMigrated(one({ audits: [oldAudit()] }), { orgId: 'org1', importer, year: 2026, n: 3, now: NOW }).inspection as any;
  assert.deepEqual([audit.number, audit.legacy_number, audit.project_id], ['AUD-2026-0003', 'AUD-2026-4821', undefined]);
  assert.equal(hasUndefined(audit), false);
  const cancelled = buildMigrated(one({ audits: [oldAudit({ status: 'cancelled' })] }), { orgId: 'org1', importer, year: 2026, n: 4, now: NOW }).inspection as any;
  assert.deepEqual([cancelled.status, cancelled.score, cancelled.closure], ['cancelled', undefined, undefined]);
});

// ─── the arguments ────────────────────────────────────────────────────────

test('parseArgs: dry run unless --apply; a real email; a whole-number limit', () => {
  assert.deepEqual(parseArgs([]).errors, []);
  assert.equal(parseArgs([]).apply, false);
  const a = parseArgs(['--email', 'boss@example.test', '--apply', '--yes', '--limit', '5', '--org', 'org1']);
  assert.deepEqual([a.apply, a.yes, a.limit, a.org, a.errors], [true, true, 5, 'org1', []]);
  assert.match(parseArgs(['--email', 'YOUR_ADMIN_EMAIL']).errors[0], /is not an email address/);
  assert.match(parseArgs(['--limit', '0']).errors[0], /whole number/);
  assert.match(parseArgs(['--nope']).errors[0], /unknown option/);
  assert.match(parseArgs(['--email']).errors[0], /needs a value/);
});

// ─── the whole run, against an in-memory database ─────────────────────────

const LIB = { planMigration, buildMigrated, counterDocId, MOVE_ROLES: [...OVERRIDERS] };
function memory(opts: { role?: string; org?: string; failCalls?: number[]; failCode?: string; confirm?: boolean; extra?: Record<string, any> } = {}) {
  const store: Record<string, any> = {
    'inspections/oi1': oldInsp(), 'inspections/oi2': oldInsp({ id: 'oi2', status: 'Ongoing', created_at: '2026-03-02T09:00:00.000Z' }),
    'audits/oa1': oldAudit(), 'checklist_runs/or1': oldRun(), ...opts.extra,
  };
  const logs: string[] = [];
  let calls = 0;
  const writesBefore: string[] = [];
  const io = {
    log: (s: string) => logs.push(s),
    getPointer: async () => ({ docId: 'adm', role: opts.role ?? 'ADMIN', org_id: opts.org ?? 'org1', name: 'The Admin' }),
    readLegacy: async (orgId: string) => {
      const ofOrg = (col: string) => Object.entries(store).filter(([p, d]) => p.startsWith(`${col}/`) && d.org_id === orgId).map(([p, d]) => ({ ...d, id: p.split('/')[1] }));
      const records = ofOrg('inspections');
      return { inspections: records.filter(d => !d.number), audits: ofOrg('audits'), runs: ofOrg('checklist_runs'), existingIds: records.map(d => d.id), templates, people };
    },
    getCounter: async (orgId: string, kind: string, year: number) => store[`counters/${counterDocId(kind as any, orgId, year)}`]?.value ?? 0,
    migrateOne: async (c: any, x: any) => {
      calls++;
      if (opts.failCalls?.includes(calls)) throw Object.assign(new Error('forced'), { code: opts.failCode ?? 'unavailable' });
      const pending: Array<[string, any]> = [];
      const tx = { get: async (p: string) => store[p] ?? null, set: (p: string, d: any) => pending.push([p, d]), update: (p: string, d: any) => pending.push([p, { ...store[p], ...d }]) };
      const r = await migrateTransaction(tx, LIB, c, x);
      for (const [p, d] of pending) store[p] = d;
      return r;
    },
    confirm: async () => opts.confirm ?? true,
  };
  void writesBefore;
  return { io, store, logs };
}
const go = (m: ReturnType<typeof memory>, argv: string[], clock?: () => number) => runMigration({ args: parseArgs(argv), uid: 'uid-adm', email: 'adm@example.test', io: m.io as any, lib: LIB, clock: clock ?? (() => NOW) });
const migrated = (m: ReturnType<typeof memory>) => Object.entries(m.store).filter(([p]) => p.startsWith('inspections/mig_'));

test('a dry run reads and reports, writes nothing, and says how to go on', async () => {
  const m = memory();
  const snapshot = structuredClone(m.store);
  const r = await go(m, []);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(m.store, snapshot, 'nothing was written');
  const out = m.logs.join('\n');
  assert.match(out, /MODE: DRY RUN/);
  assert.match(out, /Old inspections to copy \.+ 2/);
  assert.match(out, /Old audits to copy \.+ 1/);
  assert.match(out, /Old checklist runs to copy \.+ 1/);
  assert.match(out, /INS-2026-0001 to INS-2026-0002, oldest first/);
  assert.match(out, /AUD-2026-0001 to AUD-2026-0001/);
  assert.match(out, /inspections: Closed -> closed: 1/);
  assert.match(out, /Things to know/);
  assert.match(out, /run the same command again with --apply/);
});

test('apply: numbered copies, one per old record, the old records untouched, a second run copies nothing', async () => {
  const m = memory();
  const before = structuredClone(m.store);
  const r = await go(m, ['--apply', '--yes']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.created, 4);
  assert.deepEqual(migrated(m).map(([p]) => p).sort(), ['inspections/mig_a_oa1', 'inspections/mig_i_oi1', 'inspections/mig_i_oi2', 'inspections/mig_r_or1']);
  assert.deepEqual(r.numbers.sort(), ['AUD-2026-0001', 'CHK-2026-0001', 'INS-2026-0001', 'INS-2026-0002']);
  for (const p of Object.keys(before)) assert.deepEqual(m.store[p], before[p], `the old record ${p} was not changed`);
  assert.deepEqual([m.store['counters/ins_org1_2026'].value, m.store['counters/aud_org1_2026'].value, m.store['counters/chk_org1_2026'].value], [2, 1, 1]);
  const again = await go(m, ['--apply', '--yes']);
  assert.equal(again.created, 0);
  assert.match(m.logs.join('\n'), /Already copied \(skipped\) \.+ 4/);
  assert.equal(migrated(m).length, 4);
});

test('numbers follow the age of the records: the oldest inspection gets 0001', async () => {
  const m = memory();
  await go(m, ['--apply', '--yes']);
  assert.equal(m.store['inspections/mig_i_oi1'].number, 'INS-2026-0001', 'oi1 was made on 1 March, oi2 on 2 March');
  assert.equal(m.store['inspections/mig_i_oi2'].number, 'INS-2026-0002');
});

test('a run that fails half way keeps what it copied; running again finishes it with no gap and no duplicate', async () => {
  const m = memory({ failCalls: [3] });
  const first = await go(m, ['--apply', '--yes']);
  assert.equal(first.exitCode, 1);
  assert.deepEqual([first.created, first.failed.length], [3, 1]);
  assert.match(m.logs.join('\n'), /Run the command again to retry the failed ones/);
  const done = migrated(m).length;
  assert.equal(done, 3);
  const second = await runMigration({ args: parseArgs(['--apply', '--yes']), uid: 'u', email: 'e', io: { ...memoryIoFrom(m) } as any, lib: LIB, clock: () => NOW });
  assert.equal(second.created, 1);
  assert.equal(migrated(m).length, 4);
  const numbers = migrated(m).map(([, d]) => d.number).sort();
  assert.deepEqual(numbers, ['AUD-2026-0001', 'CHK-2026-0001', 'INS-2026-0001', 'INS-2026-0002'], 'no number skipped, none reused');
});
function memoryIoFrom(m: ReturnType<typeof memory>) {
  // the same database, with the failure switched off (the connection is back)
  return { ...m.io, migrateOne: async (c: any, x: any) => {
    const pending: Array<[string, any]> = [];
    const tx = { get: async (p: string) => m.store[p] ?? null, set: (p: string, d: any) => pending.push([p, d]), update: (p: string, d: any) => pending.push([p, { ...m.store[p], ...d }]) };
    const r = await migrateTransaction(tx, LIB, c, x);
    for (const [p, d] of pending) m.store[p] = d;
    return r;
  } };
}

test('three failures in a row stop the run; a refusal of the very first write explains the usual cause', async () => {
  const m = memory({ failCalls: [1, 2, 3, 4], failCode: 'permission-denied' });
  const r = await go(m, ['--apply', '--yes']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.failed.length, 3);
  assert.equal(r.created, 0);
  const out = m.logs.join('\n');
  assert.match(out, /Three failures in a row: stopping/);
  assert.match(out, /counters for inspections, audits and checklists are not in the deployed rules yet/);
  assert.equal(migrated(m).length, 0);
});

test('who may run it, which organisation, how many, and the confirmation', async () => {
  for (const role of ['WORKER', 'HSE_MANAGER', 'CLIENT_VIEWER']) {
    const m = memory({ role });
    const r = await go(m, ['--apply', '--yes']);
    assert.equal(r.exitCode, 1, role);
    assert.match(m.logs.join('\n'), /cannot run the move/);
    assert.equal(migrated(m).length, 0);
  }
  const other = memory({ role: 'ORG_ADMIN' });
  assert.equal((await go(other, ['--org', 'org2', '--apply', '--yes'])).exitCode, 1, 'an organisation administrator moves their own organisation only');
  const platform = memory({ role: 'ADMIN', extra: { 'inspections/zz': oldInsp({ id: 'zz', org_id: 'org2' }) } });
  assert.equal((await go(platform, ['--org', 'org2', '--apply', '--yes'])).created, 1, 'the platform ADMIN may name another organisation');
  const limited = memory();
  assert.equal((await go(limited, ['--apply', '--yes', '--limit', '2'])).created, 2);
  assert.match(limited.logs.join('\n'), /--limit 2: only the first 2 of 4/);
  const declined = memory({ confirm: false });
  const d = await go(declined, ['--apply']);
  assert.equal(d.created, 0);
  assert.match(declined.logs.join('\n'), /Cancelled\. Nothing was written\./);
  assert.equal(migrated(declined).length, 0);
});

test('a record deleted between the plan and the copy is reported, not copied; a run that crosses midnight on 31 December numbers the later ones in the new year', async () => {
  const m = memory();
  const orig = m.io.migrateOne;
  let n = 0;
  m.io.migrateOne = async (c: any, x: any) => { if (++n === 1) delete m.store[c.ref]; return orig(c, x); };
  const r = await go(m, ['--apply', '--yes']);
  assert.deepEqual([r.created, r.gone], [3, 1]);
  const m2 = memory();
  let t = Date.UTC(2026, 11, 31, 23, 59, 55);
  const r2 = await go(m2, ['--apply', '--yes'], () => { const v = t; t += 2000; return v; });
  assert.equal(r2.created, 4);
  const years = new Set(migrated(m2).map(([, d]) => String(d.number).split('-')[1]));
  assert.deepEqual([...years].sort(), ['2026', '2027']);
});

// ─── the copies under the generated rules ─────────────────────────────────

const realNow = Date.now;
const clock = { now: T0 };
beforeEach(() => {
  Date.now = () => clock.now;
  clock.now = T0;
  fake.world = newInspWorld();
  fake.uid = PEOPLE.conductor.uid;
  fake.serverNow = T0;
  fake.notifications = [];
  fake.deniedNotifications = [];
  fake.commits = 0;
});
process.on('exit', () => { Date.now = realNow; });

const orgUsers = Object.values(PEOPLE).map(p => ({ id: p.id, org_id: p.org, role: p.role, project_ids: p.projects, status: 'active', name: p.name }));
function seedCopy(source: Record<string, unknown>, kind: 'inspections' | 'audits' | 'checklist_runs', n = 1) {
  const c = planMigration({ inspections: kind === 'inspections' ? [source] : [], audits: kind === 'audits' ? [source] : [], runs: kind === 'checklist_runs' ? [source] : [], existingIds: [], templates, people: [{ id: 'conductor', name: 'Site Super' }, { id: 'rev', name: 'Rev Officer' }, { id: 'w', name: 'Wally Worker' }], now: T0 } as any).toCreate[0];
  const built = buildMigrated(c, { orgId: 'org1', importer: { id: 'adm', name: 'The Admin', role: 'ADMIN', org_id: 'org1' } as any, year: 2026, n, now: T0 }) as any;
  // what the database would hold: sentinels become timestamps
  const resolve = (v: any): any => Array.isArray(v) ? v.map(resolve) : v && typeof v === 'object' ? (v.__sentinel === 'timestamp' ? new Ts(v.ms) : v.__sentinel === 'serverTimestamp' ? new Ts(T0) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x)]))) : v;
  fake.world.docs[`/inspections/${c.targetId}`] = resolve(built.inspection);
  return c.targetId;
}
const stepAs = async (who: keyof typeof PEOPLE, id: string, step: any, note = 'a note that is long enough') => {
  fake.uid = PEOPLE[who].uid;
  clock.now += 10 * MIN; fake.serverNow = clock.now;
  return performInspectionStep({ inspectionId: id, step, actor: actorOf(PEOPLE[who]), note, orgUsers });
};

test('a copied closed inspection can be reopened by an approver under the generated rules, worked on and closed again', async () => {
  const id = seedCopy(oldInsp({ person_responsible_id: 'conductor' }), 'inspections');
  const open = await stepAs('approver', id, 'reopen', 'A photo turned up that changes item three.');
  assert.ok(open.ok === true, open.ok === false ? open.reason : '');
  assert.equal(fake.world.docs[`/inspections/${id}`].status, 'in_progress');
  assert.deepEqual(fake.world.docs[`/inspections/${id}`].history.map((h: any) => h.action), ['migrate', 'reopen']);
  fake.uid = PEOPLE.conductor.uid;
  const held = { ...fake.world.docs[`/inspections/${id}`], id };
  const s = saveInspection({ doc: held as any, actor: actorOf(PEOPLE.conductor), next: { answers: { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'pass', note: 'rechecked' } }, findings: [] } });
  assert.ok(s.ok === true, s.ok === false ? s.reason : '');
  assert.equal(await (s as any).synced, true);
  const sub = await stepAs('conductor', id, 'submit');
  assert.ok(sub.ok === true, sub.ok === false ? sub.reason : '');
  const closed = await stepAs('reviewer', id, 'close');
  assert.ok(closed.ok === true, closed.ok === false ? closed.reason : '');
  assert.equal(fake.world.docs[`/inspections/${id}`].status, 'closed');
});

test('copied records in every stage take their next step under the generated rules: scheduled starts, in progress is saved and submitted, an audit with no project is reopened', async () => {
  const sched = seedCopy(oldInsp({ id: 'os', status: 'Scheduled' }), 'inspections', 1);
  const st = await stepAs('conductor', sched, 'start');
  assert.ok(st.ok === true, st.ok === false ? st.reason : '');

  const prog = seedCopy(oldInsp({ id: 'op', status: 'Ongoing', passed_item_ids: ['i1'], findings: [] }), 'inspections', 2);
  fake.uid = PEOPLE.conductor.uid;
  const held = { ...fake.world.docs[`/inspections/${prog}`], id: prog };
  const s = saveInspection({ doc: held as any, actor: actorOf(PEOPLE.conductor), next: { answers: { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'pass' } } } });
  assert.ok(s.ok === true, s.ok === false ? s.reason : '');
  await (s as any).synced;
  const sub = await stepAs('conductor', prog, 'submit');
  assert.ok(sub.ok === true, sub.ok === false ? sub.reason : '');

  const audit = seedCopy(oldAudit({ conducted_by: 'Site Super' }), 'audits', 1);
  assert.equal(fake.world.docs[`/inspections/${audit}`].project_id, undefined);
  const re = await stepAs('approver', audit, 'reopen', 'The auditor found a missing document.');
  assert.ok(re.ok === true, re.ok === false ? re.reason : '');
  assert.equal(fake.deniedNotifications.length, 0);
});
