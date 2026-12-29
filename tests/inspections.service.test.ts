// inspectionsService.ts end to end. The service runs unchanged against an in-memory Firestore (tests/helpers/fakeFirestore.ts)
// whose every write is judged by the GENERATED rules (inspections, actions, counters, notifications), so this exercises: the
// transaction that numbers records, server-time stamping, fresh reads before acting, findings becoming actions one commit
// each (the database accepts a counter that moves by exactly one), finishing a submission that stopped half way without
// duplicating, offline-safe saves, what happens when the database refuses, the live list's scope, and notifications.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { fake } from './helpers/fakeFirestore';
import { Ts } from './helpers/rulesSim';
import { ITEMS, MIN, PEOPLE, T0, actorOf, answersOf, content, newInspWorld, type Person } from './helpers/inspectionFixtures';
import {
  NOT_SYNCED, createInspection, describeInspectionError, logInspectionError, performInspectionStep, saveInspection, subscribeInspections,
} from '../src/services/inspectionsService';
import { LEGACY_MESSAGE } from '../src/lib/inspections/engine';
import type { StepId } from '../src/lib/inspections/model';

const realNow = Date.now;
const clock = { now: T0 };
beforeEach(() => {
  Date.now = () => clock.now;
  clock.now = T0;
  fake.world = newInspWorld();
  fake.uid = PEOPLE.planner.uid;
  fake.serverNow = T0;
  fake.notifications = [];
  fake.deniedNotifications = [];
  fake.lastDenied = null;
  fake.commits = 0;
});
process.on('exit', () => { Date.now = realNow; });

const orgUsers = Object.values(PEOPLE).map(p => ({ id: p.id, org_id: p.org, role: p.role, project_ids: p.projects, status: 'active', name: p.name }));
const at = (ms: number) => { clock.now = ms; fake.serverNow = ms; };
const tick = (mins = 10) => at(clock.now + mins * MIN);
const settle = () => new Promise(r => setTimeout(r, 0));
const rec = (id: string) => fake.world.docs[`/inspections/${id}`];
const counter = (kind: string, year = 2026) => fake.world.docs[`/counters/${kind}_org1_${year}`];
const mustOk = (r: any, label: string) => assert.ok(r.ok === true, `${label}: ${r.reason}`);

async function make(over: Record<string, unknown> = {}, o: { who?: Person; status?: 'scheduled' | 'in_progress' } = {}) {
  const who = o.who ?? PEOPLE.planner;
  fake.uid = who.uid;
  const r = await createInspection({ actor: actorOf(who), orgId: who.org, content: content(over), status: o.status, orgUsers });
  assert.ok(r.ok === true, r.ok === false ? r.reason : '');
  return (r as any).inspection;
}
async function step(who: Person, id: string, s: StepId, o: { note?: string; justification?: string; fields?: any } = {}) {
  fake.uid = who.uid;
  tick();
  return performInspectionStep({ inspectionId: id, step: s, actor: actorOf(who), note: o.note ?? 'a note that is long enough', justification: o.justification, fields: o.fields, orgUsers });
}
/** What the screen would do: save from the copy it holds (the live list's copy). */
const save = (who: Person, id: string, next: any, held = rec(id)) => { fake.uid = who.uid; tick(1); return saveInspection({ doc: { ...held, id }, actor: actorOf(who), next }); };
const finding = (id: string, item: string, over: Record<string, unknown> = {}) =>
  ({ id, item_id: item, description: `Problem found at ${item}`, risk: 'High', owner_id: 'rev', due_date: '2026-12-01', ...over });

async function withErrors<T>(fn: () => Promise<T>): Promise<{ value: T; errors: unknown[][] }> {
  const orig = console.error;
  const errors: unknown[][] = [];
  console.error = (...a: unknown[]) => { errors.push(a); };
  try { return { value: await fn(), errors }; } finally { console.error = orig; }
}

/** A record in progress with every item answered, ready to be submitted. */
async function inProgress(over: Record<string, unknown> = {}, o: { who?: Person } = {}) {
  const r = await make(over, o);
  mustOk(await step(PEOPLE.conductor, r.id, 'start'), 'start');
  return r.id as string;
}

// ─── creating ─────────────────────────────────────────────────────────────

test('createInspection: numbers each kind in its own sequence, server-stamped, the conductor told', async () => {
  const a = await make();
  const b = await make({ title: 'Level 3 walk' });
  const audit = await make({ kind: 'audit', title: 'Quarterly audit' });
  fake.uid = PEOPLE.worker.uid;
  const quick = await createInspection({ actor: actorOf(PEOPLE.worker), orgId: 'org1', content: content({ kind: 'quick', title: 'Housekeeping round', due_date: undefined, conductor_id: undefined }), orgUsers });
  mustOk(quick, 'a worker\'s quick check');
  assert.deepEqual([a.number, b.number, audit.number, (quick as any).inspection.number], ['INS-2026-0001', 'INS-2026-0002', 'AUD-2026-0001', 'CHK-2026-0001']);
  assert.deepEqual([a.status, a.creator_id, a.conductor_id, a.org_id, a.inspection_year], ['scheduled', 'planner', 'conductor', 'org1', 2026]);
  assert.deepEqual([(quick as any).inspection.status, (quick as any).inspection.conductor_id, (quick as any).inspection.creator_id], ['in_progress', 'w', 'w']);
  assert.equal(a.history.length, 1);
  assert.deepEqual([a.history[0].action, a.history[0].from, a.history[0].stage, a.history[0].user_id], ['create', 'scheduled', 'scheduled', 'planner']);
  assert.ok(a.last_transition_at instanceof Ts && a.created_at instanceof Ts && a.stage_times.scheduled instanceof Ts, 'times are the database\'s');
  assert.deepEqual([counter('ins').value, counter('aud').value, counter('chk').value], [2, 1, 1]);
  assert.equal(Object.keys(counter('ins')).sort().join(','), 'org_id,value,year', 'the counter document carries no docId field');
  await settle();
  const told = fake.notifications.filter(n => n.message.includes('INS-2026-0001'));
  assert.deepEqual(told.map(n => n.user_id), ['conductor'], 'the conductor is told it was assigned; not the planner who made it');
  assert.equal(fake.deniedNotifications.length, 0, 'the database accepted every notification');
});

test('createInspection: a record can be started at once, and a record\'s conductor is the person who makes a quick check', async () => {
  const r = await make({}, { status: 'in_progress', who: PEOPLE.conductor });
  assert.deepEqual([r.status, r.conductor_id, r.creator_id], ['in_progress', 'conductor', 'conductor']);
  assert.deepEqual(r.history.map((h: any) => h.action), ['create']);
});

test('createInspection: a role that cannot, and bad input, are refused before the database is touched', async () => {
  fake.uid = PEOPLE.viewer.uid;
  const viewer = await createInspection({ actor: actorOf(PEOPLE.viewer), orgId: 'org1', content: content() });
  assert.ok(viewer.ok === false && /Your role \(CLIENT_VIEWER\) cannot create this kind of record\./.test(viewer.reason));
  fake.uid = PEOPLE.worker.uid;
  const worker = await createInspection({ actor: actorOf(PEOPLE.worker), orgId: 'org1', content: content() });
  assert.ok(worker.ok === false && /Your role \(WORKER\)/.test(worker.reason), 'a worker conducts quick checks, not inspections');
  fake.uid = PEOPLE.planner.uid;
  const bad = await createInspection({ actor: actorOf(PEOPLE.planner), orgId: 'org1', content: content({ project_id: '', items: [], title: '' }), orgUsers });
  assert.ok(bad.ok === false && bad.reason.length > 10);
  const wrongConductor = await createInspection({ actor: actorOf(PEOPLE.planner), orgId: 'org1', content: content({ conductor_id: 'v' }), orgUsers });
  assert.ok(wrongConductor.ok === false, 'a viewer cannot be made the conductor');
  assert.equal(fake.commits, 0);
  assert.equal(counter('ins'), undefined, 'no number was consumed');
});

test('createInspection: when the database refuses, the real error is logged, the person is told plainly, and no number is used', async () => {
  fake.uid = PEOPLE.otherProj.uid; // an HSE officer of ANOTHER project
  const { value, errors } = await withErrors(() => createInspection({ actor: actorOf(PEOPLE.otherProj), orgId: 'org1', content: content(), orgUsers }));
  assert.ok(value.ok === false);
  assert.equal((value as any).reason, describeInspectionError({ code: 'permission-denied' }));
  assert.equal(counter('ins'), undefined, 'the counter and the record stand or fall together');
  assert.equal(Object.keys(fake.world.docs).filter(p => p.startsWith('/inspections/')).length, 0);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /^\[INSPECTIONS\] create record failed/);
  assert.equal((errors[0][1] as any).code, 'permission-denied');
});

// ─── saving answers and findings ──────────────────────────────────────────

test('saveInspection: one dotted path per answer, so two devices recording different answers keep both', async () => {
  const id = await inProgress();
  const held = { ...rec(id) };                       // both devices hold the record as it is now
  const a = save(PEOPLE.conductor, id, { answers: { i1: { value: 'pass' } } }, held);
  assert.ok(a.ok === true && a.changed === true);
  assert.equal(await (a as any).synced, true);
  const b = save(PEOPLE.conductor, id, { answers: { i1: { value: 'pass' }, i2: { value: 'pass', note: 'checked twice' } } }, held); // a stale copy: it does not know i1 is saved
  assert.ok(b.ok === true);
  assert.equal(await (b as any).synced, true);
  assert.deepEqual(Object.keys(rec(id).answers).sort(), ['i1', 'i2'], 'the second device did not wipe the first one\'s answer');
  assert.equal(rec(id).answers.i2.note, 'checked twice');
  assert.ok(rec(id).updated_at instanceof Ts);
  assert.equal(rec(id).status, 'in_progress');
});

test('saveInspection: findings are saved as a list; saving what is already saved writes nothing', async () => {
  const id = await inProgress();
  const r = save(PEOPLE.conductor, id, { answers: { i1: { value: 'fail' } }, findings: [finding('f1', 'i1')] });
  assert.ok(r.ok === true && r.changed === true);
  assert.equal(await (r as any).synced, true);
  assert.equal(rec(id).findings.length, 1);
  const commits = fake.commits;
  const again = save(PEOPLE.conductor, id, { answers: { i1: { value: 'fail' } }, findings: [finding('f1', 'i1')] });
  assert.ok(again.ok === true && again.changed === false);
  assert.equal(fake.commits, commits, 'nothing changed, so nothing was written');
});

test('saveInspection: refused by the engine, from the copy in hand, without touching the database', async () => {
  const id = await inProgress();
  const commits = fake.commits;
  const other = save(PEOPLE.reviewer, id, { answers: { i1: { value: 'pass' } } });
  assert.ok(other.ok === false && /Only the conductor/.test(other.reason));
  const bogus = save(PEOPLE.conductor, id, { answers: { nope: { value: 'pass' } } });
  assert.ok(bogus.ok === false);
  const nothing = save(PEOPLE.conductor, id, {});
  assert.ok(nothing.ok === false && /nothing to save/i.test(nothing.reason));
  const scheduled = await make({ title: 'Not started' });
  const early = save(PEOPLE.conductor, scheduled.id, { answers: { i1: { value: 'pass' } } });
  assert.ok(early.ok === false && /in progress/.test(early.reason));
  assert.equal(fake.commits, commits + 1, 'the only commit since is the create of the record that was never started');
});

test('saveInspection: an answer the database refuses (the record moved on meanwhile) reports it, and logs the real error', async () => {
  const id = await inProgress();
  const held = { ...rec(id) };                       // the copy the screen holds
  mustOk(await step(PEOPLE.approver, id, 'cancel', { note: 'the plan changed' }), 'cancelled by someone else');
  const { value, errors } = await withErrors(async () => {
    const r = save(PEOPLE.conductor, id, { answers: { i1: { value: 'pass' } } }, held);
    assert.ok(r.ok === true, 'decided from the stale copy: it looks fine');
    return (r as any).synced as Promise<boolean>;
  });
  assert.equal(await value, false, 'the database said no');
  assert.equal(rec(id).answers?.i1, undefined);
  assert.equal(errors.length >= 1, true);
});

// ─── the life of a record ─────────────────────────────────────────────────

test('steps: an inspection from scheduled to closed, each by the right person, with the database\'s own times and the right people told', async () => {
  const r = await make();
  mustOk(await step(PEOPLE.conductor, r.id, 'start'), 'start');
  assert.equal(rec(r.id).status, 'in_progress');
  const saved = save(PEOPLE.conductor, r.id, { answers: answersOf('pass') });
  assert.ok(saved.ok === true); await (saved as any).synced;
  const blocked = await step(PEOPLE.conductor, r.id, 'close');
  assert.ok(blocked.ok === false, 'cannot close before it is submitted');
  fake.notifications = [];
  const sub = await step(PEOPLE.conductor, r.id, 'submit');
  mustOk(sub, 'submit');
  assert.equal(rec(r.id).status, 'submitted');
  assert.deepEqual([rec(r.id).score.percent, rec(r.id).score.passed, rec(r.id).submission.by], [100, 3, 'conductor']);
  assert.ok(rec(r.id).submission.at instanceof Ts && rec(r.id).stage_times.submitted instanceof Ts);
  await settle();
  assert.deepEqual(fake.notifications.map(n => n.user_id), ['app'], 'the HSE manager of the project is told it is waiting for review');

  const self = await step(PEOPLE.conductor, r.id, 'close');
  assert.ok(self.ok === false && /conductor|submitted|someone else|another/i.test(self.reason), `the conductor cannot close their own record: ${JSON.stringify(self)}`);
  fake.notifications = [];
  const closed = await step(PEOPLE.reviewer, r.id, 'close', { note: 'Reviewed and agreed.' });
  mustOk(closed, 'close');
  assert.equal(rec(r.id).status, 'closed');
  assert.equal(rec(r.id).closure.by, 'rev');
  assert.deepEqual(rec(r.id).history.map((h: any) => h.action), ['create', 'start', 'submit', 'close']);
  await settle();
  assert.deepEqual(fake.notifications.map(n => n.user_id).sort(), ['conductor', 'planner'], 'the conductor and the creator are told; not the person who closed it');
  assert.equal(fake.deniedNotifications.length, 0);
});

test('steps: an audit is closed by an approver only; send back returns it to the conductor; cancel and reopen', async () => {
  const id = await inProgress({ kind: 'audit', title: 'Quarterly audit' });
  const s = save(PEOPLE.conductor, id, { answers: answersOf('pass') }); await (s as any).synced;
  mustOk(await step(PEOPLE.conductor, id, 'submit'), 'submit');
  const officer = await step(PEOPLE.reviewer, id, 'close');
  assert.ok(officer.ok === false, 'an HSE officer cannot close an audit');
  mustOk(await step(PEOPLE.approver, id, 'send_back', { note: 'Please recheck item two.' }), 'send back');
  assert.equal(rec(id).status, 'in_progress');
  fake.notifications = [];
  mustOk(await step(PEOPLE.conductor, id, 'submit'), 'submit again');
  mustOk(await step(PEOPLE.approver, id, 'close'), 'close');
  mustOk(await step(PEOPLE.approver, id, 'reopen', { note: 'A new document turned up.' }), 'reopen');
  assert.equal(rec(id).status, 'in_progress');
  assert.deepEqual(rec(id).history.map((h: any) => h.action), ['create', 'start', 'submit', 'send_back', 'submit', 'close', 'reopen']);
  mustOk(await step(PEOPLE.approver, id, 'cancel', { note: 'Not needed any more.' }), 'cancel');
  assert.equal(rec(id).status, 'cancelled');
  const none = await step(PEOPLE.approver, id, 'start');
  assert.ok(none.ok === false, 'nothing is done to a cancelled record');
});

test('steps: reassign changes the conductor, tells the new one and the previous one; a viewer cannot be chosen', async () => {
  const r = await make();
  fake.notifications = [];
  const bad = await step(PEOPLE.approver, r.id, 'reassign', { fields: { conductor_id: 'v' }, note: 'Covering for leave' });
  assert.ok(bad.ok === false);
  mustOk(await step(PEOPLE.approver, r.id, 'reassign', { fields: { conductor_id: 'rev' }, note: 'Covering for leave' }), 'reassign');
  assert.equal(rec(r.id).conductor_id, 'rev');
  await settle();
  assert.deepEqual(fake.notifications.map(n => n.user_id).sort(), ['conductor', 'rev']);
  assert.equal(fake.deniedNotifications.length, 0);
});

test('steps: a missing record, an old record with no number, and a step already taken, are refused; nothing is written', async () => {
  const gone = await step(PEOPLE.conductor, 'nope', 'start');
  assert.ok(gone.ok === false && /no longer exists/.test(gone.reason));
  fake.world.docs['/inspections/old1'] = { org_id: 'org1', project_id: 'proj', status: 'Ongoing', title: 'Old one', person_responsible_id: 'conductor' };
  const legacy = await step(PEOPLE.conductor, 'old1', 'start');
  assert.ok(legacy.ok === false);
  assert.equal(legacy.reason, LEGACY_MESSAGE);
  const r = await make();
  mustOk(await step(PEOPLE.conductor, r.id, 'start'), 'start');
  const commits = fake.commits;
  const twice = await step(PEOPLE.conductor, r.id, 'start');
  assert.ok(twice.ok === false, 'the record was read again from the server: it is already in progress');
  assert.equal(fake.commits, commits);
});

test('steps: when the database refuses, the real error is logged and the person is told plainly', async () => {
  const r = await make();
  fake.uid = PEOPLE.otherProj.uid;
  tick();
  const { value, errors } = await withErrors(() => performInspectionStep({ inspectionId: r.id, step: 'start', actor: actorOf(PEOPLE.conductor), note: 'a note that is long enough', orgUsers }));
  assert.ok(value.ok === false);                       // the engine accepted the conductor; the database refused who is really signed in
  assert.equal((value as any).reason, describeInspectionError({ code: 'permission-denied' }));
  assert.equal(rec(r.id).status, 'scheduled');
  assert.match(String(errors[0][0]), /^\[INSPECTIONS\] step "start" failed/);
  assert.equal((errors[0][1] as any).from, 'scheduled');
});

// ─── findings become actions ──────────────────────────────────────────────

async function withThreeFindings() {
  const id = await inProgress();
  const s = save(PEOPLE.conductor, id, {
    answers: { i1: { value: 'fail' }, i2: { value: 'partial' }, i3: { value: 'fail' } },
    findings: [finding('f1', 'i1', { risk: 'Critical' }), finding('f2', 'i2', { risk: 'Low', owner_id: 'app' }), finding('f3', 'i3')],
  });
  assert.ok(s.ok === true, s.ok === false ? s.reason : ''); await (s as any).synced;
  return id;
}

test('submit with three findings: three actions, one commit each (the counter moves by one), linked back into the findings', async () => {
  const id = await withThreeFindings();
  fake.notifications = [];
  const before = fake.commits;
  const r = await step(PEOPLE.conductor, id, 'submit');
  mustOk(r, 'submit');
  assert.equal(fake.commits - before, 4, 'three actions, one commit each, and the submission');
  assert.equal(counter('act').value, 3);
  const doc = rec(id);
  assert.equal(doc.status, 'submitted');
  assert.deepEqual(doc.findings.map((f: any) => f.action_ref).sort(), ['ACT-2026-0001', 'ACT-2026-0002', 'ACT-2026-0003']);
  assert.ok(doc.findings.every((f: any) => !!f.action_id && fake.world.docs[`/actions/${f.action_id}`]), 'every link points at a real action');
  assert.equal((r as any).actions.length, 3);
  const a1 = fake.world.docs[`/actions/${doc.findings.find((f: any) => f.id === 'f1').action_id}`];
  assert.deepEqual([a1.status, a1.priority, a1.owner_id, a1.due_date, a1.org_id, a1.project_id], ['OPEN', 'critical', 'rev', '2026-12-01', 'org1', 'proj']);
  assert.deepEqual([a1.source.type, a1.source.id, a1.source.ref, a1.source.item], ['inspection', id, doc.number, 'f1']);
  assert.ok(a1.created_at instanceof Ts, 'the action\'s time is the database\'s');
  await settle();
  const owners = fake.notifications.filter(n => n.link_page === 'actions').map(n => n.user_id).sort();
  assert.deepEqual(owners, ['app', 'rev', 'rev'], 'each action\'s owner is told (the submitter is not an owner here)');
  assert.equal(fake.deniedNotifications.length, 0);
});

test('submit with findings that stopped half way: trying again finishes it and makes no action twice', async () => {
  const id = await withThreeFindings();
  const world = fake.world;
  const orig = world.commit.bind(world);
  let actionCommits = 0;
  world.commit = ((uid: any, ops: any, now: any) => {
    if (ops.some((o: any) => String(o.path).startsWith('/actions/')) && ++actionCommits === 2) return { ok: false, op: ops[0], why: 'forced for the test' } as any;
    return orig(uid, ops, now);
  }) as any;
  const first = await withErrors(() => step(PEOPLE.conductor, id, 'submit'));
  assert.ok(first.value.ok === false);
  assert.match((first.value as any).reason, /1 action was already raised/);
  assert.equal(rec(id).status, 'in_progress', 'the record did not move');
  assert.equal(counter('act').value, 1);
  assert.equal(Object.keys(fake.world.docs).filter(p => p.startsWith('/actions/')).length, 1);

  world.commit = orig as any;                       // the connection is back
  const again = await step(PEOPLE.conductor, id, 'submit');
  mustOk(again, 'second attempt');
  assert.equal(rec(id).status, 'submitted');
  assert.equal(Object.keys(fake.world.docs).filter(p => p.startsWith('/actions/')).length, 3, 'three actions in all: the first was reused, not made again');
  assert.equal(counter('act').value, 3);
  assert.deepEqual(rec(id).findings.map((f: any) => f.action_ref).sort(), ['ACT-2026-0001', 'ACT-2026-0002', 'ACT-2026-0003']);
  assert.equal((again as any).actions.length, 2, 'this attempt made two; the third link came from the first attempt');
});

test('a worker\'s quick check: completed with nothing to report; with a finding it needs somebody who may raise actions', async () => {
  fake.uid = PEOPLE.worker.uid;
  const q = await createInspection({ actor: actorOf(PEOPLE.worker), orgId: 'org1', content: content({ kind: 'quick', title: 'Housekeeping round', due_date: undefined, conductor_id: undefined }), orgUsers });
  mustOk(q, 'create');
  const id = (q as any).inspection.id;
  const s1 = save(PEOPLE.worker, id, { answers: answersOf('pass') }); assert.ok(s1.ok === true); await (s1 as any).synced;
  mustOk(await step(PEOPLE.worker, id, 'complete'), 'complete');
  assert.equal(rec(id).status, 'closed');

  fake.uid = PEOPLE.worker.uid;
  const q2 = await createInspection({ actor: actorOf(PEOPLE.worker), orgId: 'org1', content: content({ kind: 'quick', title: 'Second round', due_date: undefined, conductor_id: undefined }), orgUsers });
  const id2 = (q2 as any).inspection.id;
  const s2 = save(PEOPLE.worker, id2, { answers: { i1: { value: 'fail' }, i2: { value: 'pass' }, i3: { value: 'pass' } }, findings: [finding('f1', 'i1')] });
  assert.ok(s2.ok === true); await (s2 as any).synced;
  const commits = fake.commits;
  const refused = await step(PEOPLE.worker, id2, 'complete');
  assert.ok(refused.ok === false, 'a worker may not raise actions');
  assert.equal(fake.commits, commits, 'nothing was written');
  assert.equal(counter('act'), undefined, 'no action number was used');
});

// ─── the live list ────────────────────────────────────────────────────────

test('subscribeInspections: the organisation\'s records, old ones included; a restricted person only their projects', () => {
  const put = (id: string, over: Record<string, unknown>) => { fake.world.docs[`/inspections/${id}`] = { org_id: 'org1', project_id: 'proj', status: 'in_progress', ...over }; };
  put('a', { number: 'INS-2026-0001' }); put('b', { project_id: 'other', number: 'INS-2026-0002' }); put('c', { org_id: 'org2' }); put('old', { status: 'Ongoing' });
  const seen: string[][] = [];
  const unsub = subscribeInspections({ orgId: 'org1', projectIds: null }, l => seen.push(l.map(x => x.id as string).sort()), () => {});
  const restricted: string[][] = [];
  subscribeInspections({ orgId: 'org1', projectIds: ['proj'] }, l => restricted.push(l.map(x => x.id as string).sort()), () => {});
  const none: string[][] = [];
  subscribeInspections({ orgId: 'org1', projectIds: [] }, l => none.push(l.map(x => x.id as string)), () => {});
  assert.deepEqual(seen[0], ['a', 'b', 'old']);
  assert.deepEqual(restricted[0], ['a', 'old']);
  assert.deepEqual(none[0], []);
  assert.equal(typeof unsub, 'function');
});

// ─── plain sentences ──────────────────────────────────────────────────────

test('describeInspectionError and logInspectionError: a plain sentence for the person, the real error for the console', async () => {
  for (const code of ['permission-denied', 'aborted', 'unavailable', 'deadline-exceeded', 'failed-precondition', 'not-found', 'resource-exhausted', 'something-else']) {
    const s = describeInspectionError({ code });
    assert.ok(s.length > 20 && !s.includes(code), code);
  }
  assert.match(describeInspectionError({ code: 'unavailable' }), /kept on this device/, 'offline: saved answers are not lost');
  assert.match(describeInspectionError({}), /\[INSPECTIONS\]/);
  const { errors } = await withErrors(async () => logInspectionError('x', { code: 'c', message: 'm' }, { a: 1 }));
  assert.deepEqual(errors[0], ['[INSPECTIONS] x failed', { code: 'c', message: 'm', a: 1 }]);
  assert.ok(ITEMS.length === 3);
});

test('steps: nothing is decided while this device holds writes the server does not have', async () => {
  const id = await inProgress();
  const saved = save(PEOPLE.conductor, id, { answers: answersOf('pass') });
  assert.ok(saved.ok === true);
  await (saved as any).synced;
  fake.unsent = new Promise<void>(() => {});
  try {
    fake.uid = PEOPLE.conductor.uid;
    tick();
    const held = await performInspectionStep({ inspectionId: id, step: 'submit', actor: actorOf(PEOPLE.conductor), orgUsers, syncWaitMs: 10 });
    assert.deepEqual(held, { ok: false, reason: NOT_SYNCED });
    assert.equal(rec(id).status, 'in_progress');
  } finally { fake.unsent = null; }
  mustOk(await step(PEOPLE.conductor, id, 'submit'), 'submit once the writes are in');
});

test('steps: a lone administrator (a new test project) can conduct, submit and close with a justification', async () => {
  const r = await make({ conductor_id: 'adm', project_id: 'proj_1' }, { who: PEOPLE.admin });
  mustOk(await step(PEOPLE.admin, r.id, 'start'), 'start');
  const saved = save(PEOPLE.admin, r.id, { answers: { ...answersOf('pass'), i2: { value: 'fail' } }, findings: [finding('f1', 'i2', { owner_id: 'adm' })] });
  assert.ok(saved.ok === true, saved.ok === false ? saved.reason : '');
  await (saved as any).synced;
  mustOk(await step(PEOPLE.admin, r.id, 'submit'), 'submit');
  mustOk(await step(PEOPLE.admin, r.id, 'close', { justification: 'Only one account in the test project' }), 'close');
  assert.equal(rec(r.id).status, 'closed');
});

test("a worker's quick check with a finding: handed to a reviewer, who raises the action and closes it", async () => {
  const worker = PEOPLE.worker;
  const q = await make({ kind: 'quick', conductor_id: worker.id, due_date: undefined }, { who: worker, status: 'in_progress' });
  mustOk(await save(worker, q.id, { answers: { ...answersOf('pass'), i2: { value: 'fail' } }, findings: [finding('f1', 'i2')] }), 'save');
  const stuck = await step(worker, q.id, 'complete');
  assert.ok(!stuck.ok && /send it to a reviewer/.test(stuck.reason));
  fake.notifications = [];
  mustOk(await step(worker, q.id, 'hand_over'), 'hand over');
  assert.equal(rec(q.id).status, 'submitted');
  assert.equal(counter('act'), undefined, 'the worker raises nothing');
  await settle();
  // the reviewers of the project hear of it; the administrators and the worker do not
  assert.deepEqual(fake.notifications.map(n => n.user_id).sort(), ['app', 'conductor', 'planner', 'rev']);
  fake.notifications = [];
  const r = await step(PEOPLE.reviewer, q.id, 'review_close');
  mustOk(r, 'review and close');
  const doc = rec(q.id);
  assert.equal(doc.status, 'closed');
  const action = fake.world.docs[`/actions/${doc.findings[0].action_id}`];
  assert.deepEqual([action.status, action.priority, action.owner_id, action.source.id, action.source.item], ['OPEN', 'high', 'rev', q.id, 'f1']);
  assert.equal(doc.findings[0].action_ref, action.number);
  await settle();
  assert.ok(fake.notifications.some(n => n.user_id === worker.id && /reviewed and closed/.test(n.message)), 'the worker is told');
  assert.equal(fake.deniedNotifications.length, 0);
});
