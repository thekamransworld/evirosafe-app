// incidentsService.ts end to end. The service runs unchanged against an in-memory Firestore
// (tests/helpers/fakeFirestore.ts) whose every write is judged by the GENERATED rules, so this exercises: the
// transaction that numbers reports, server-time stamping, fresh reads before acting, a concurrent change that must
// never be overwritten, what happens when the database refuses, the live list's scope, and notifications.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { fake } from './helpers/fakeFirestore';
import { Ts } from './helpers/rulesSim';
import { MIN, P, T0, TRIAGE, content, formData, newWorld, type Person } from './helpers/incidentFixtures';
import { createIncident, describeIncidentError, performIncidentStep, subscribeIncidents, logIncidentError, notifyAfter, readInjuryDetails } from '../src/services/incidentsService';
import { wizardToContent } from '../src/lib/incidents/wizard';
import { LEGACY_MESSAGE } from '../src/lib/incidents/engine';
import { PRIVATE_DETAIL_KEYS, REPORT_TYPES, type StepId } from '../src/lib/incidents/model';

const realNow = Date.now;
const clock = { now: T0 };
beforeEach(() => {
  Date.now = () => clock.now;
  clock.now = T0;
  fake.world = newWorld();
  fake.uid = P.worker.uid;
  fake.serverNow = T0;
  fake.notifications = [];
  fake.deniedNotifications = [];
  fake.lastDenied = null;
  fake.commits = 0;
});
process.on('exit', () => { Date.now = realNow; });

const actor = (p: Person) => ({ id: p.id, name: p.name, role: p.role });
const orgUsers = Object.values(P).map(p => ({ id: p.id, org_id: p.org, role: p.role, project_ids: p.projects, status: 'active', name: p.name }));
const at = (ms: number) => { clock.now = ms; fake.serverNow = ms; };
const tick = (mins = 10) => at(clock.now + mins * MIN);
const settle = () => new Promise(r => setTimeout(r, 0));
const SUMMARY = 'The board was not tied off; the carrier lost grip on the stairs.';

async function make(o: { who?: Person; over?: Record<string, unknown>; status?: 'draft' | 'submitted' } = {}) {
  const who = o.who ?? P.worker;
  fake.uid = who.uid;
  const r = await createIncident({ actor: actor(who), orgId: who.org, content: content(o.over), status: o.status, orgUsers });
  assert.ok(r.ok === true, r.ok === false ? r.reason : '');
  return (r as any).report;
}
async function step(who: Person, id: string, s: StepId, o: { note?: string; justification?: string; fields?: any; context?: any } = {}) {
  fake.uid = who.uid;
  tick();
  return performIncidentStep({ reportId: id, step: s, actor: actor(who), note: o.note ?? 'a note that is long enough', justification: o.justification, fields: o.fields, context: o.context, orgUsers });
}
const mustOk = (r: any, label: string) => assert.ok(r.ok === true, `${label}: ${r.reason}`);
const doc = (id: string) => fake.world.docs[`/reports/${id}`];

/** Captures console.error for the duration of a callback. */
async function withErrors<T>(fn: () => Promise<T>): Promise<{ value: T; errors: unknown[][] }> {
  const orig = console.error;
  const errors: unknown[][] = [];
  console.error = (...a: unknown[]) => { errors.push(a); };
  try { return { value: await fn(), errors }; } finally { console.error = orig; }
}

// ─── creating ─────────────────────────────────────────────────────────────

test('createIncident: numbers reports INC-YYYY-NNNN in sequence, submitted, server-stamped, HSE managers told', async () => {
  const a = await make();
  const b = await make({ who: P.reviewer });
  assert.equal(a.number, 'INC-2026-0001');
  assert.equal(b.number, 'INC-2026-0002');
  assert.deepEqual([a.status, a.reporter_id, a.creator_id, a.report_year, a.org_id], ['submitted', 'w', 'w', 2026, 'org1']);
  assert.equal(a.history.length, 1);
  assert.deepEqual([a.history[0].action, a.history[0].from, a.history[0].stage, a.history[0].user_id], ['create', 'submitted', 'submitted', 'w']);
  assert.ok(a.last_transition_at instanceof Ts && a.updated_at instanceof Ts && a.stage_times.submitted instanceof Ts, 'times are the database\'s');
  assert.equal(fake.world.docs['/counters/inc_org1_2026'].value, 2);
  assert.equal(a.id.length > 5, true);
  await settle();
  const first = fake.notifications.filter(n => n.message.includes('INC-2026-0001'));
  assert.deepEqual(first.map(n => n.user_id), [P.approver.id], 'the HSE manager of the project is told; not the reporter, not another organisation');
  const n0 = first[0];
  assert.deepEqual([n0.org_id, n0.type, n0.severity, n0.read, n0.link_page, n0.link_id], ['org1', 'incident_submitted', 'warning', false, 'reports', a.id]);
  assert.equal(n0.message, 'INC-2026-0001 (Near Miss) was reported.');
  assert.equal(fake.deniedNotifications.length, 0, 'the database accepted every notification');
});

test('createIncident: a draft is not announced, and only its reporter can submit it', async () => {
  const d = await make({ status: 'draft' });
  assert.equal(d.status, 'draft'); assert.equal(d.history[0].from, 'draft');
  await settle();
  assert.equal(fake.notifications.length, 0, 'nobody is told about a draft');
  const wrong = await step(P.creator, d.id, 'submit');
  assert.ok(wrong.ok === false && /Only the person who reported it/.test(wrong.reason));
  assert.equal(doc(d.id).status, 'draft');
  const ok = await step(P.worker, d.id, 'submit');
  mustOk(ok, 'submit');
  assert.equal(doc(d.id).status, 'submitted');
  assert.deepEqual(doc(d.id).history.map((h: any) => h.action), ['create', 'submit']);
  await settle();
  assert.deepEqual(fake.notifications.map(n => n.user_id), [P.approver.id]);
});

test('createIncident: every report type the form offers is saved, each with its own number', async () => {
  for (const type of REPORT_TYPES) {
    const observation = type === 'Leadership Event' || type === 'Positive Observation';
    fake.uid = P.worker.uid;
    const r = await createIncident({ actor: actor(P.worker), orgId: 'org1', content: formData(type, observation ? { description: '' } : {}), orgUsers });
    assert.ok(r.ok === true, `${type}: ${r.ok === false ? r.reason : ''}`);
    assert.equal((r as any).report.type, type);
    tick(1);
  }
  assert.equal(fake.world.docs['/counters/inc_org1_2026'].value, 14);
  assert.deepEqual(Object.values(fake.world.docs).filter((d: any) => d.number).map((d: any) => d.number).sort().slice(-1), ['INC-2026-0014']);
  await settle();
  assert.equal(fake.deniedNotifications.length, 0);
});

test('createIncident: a role that cannot report, and bad input, are refused before the database is touched', async () => {
  fake.uid = P.viewer.uid;
  const viewer = await createIncident({ actor: actor(P.viewer), orgId: 'org1', content: content() });
  assert.ok(viewer.ok === false && /Your role \(CLIENT_VIEWER\) cannot file reports\./.test(viewer.reason));
  fake.uid = P.worker.uid;
  const bad = await createIncident({ actor: actor(P.worker), orgId: 'org1', content: content({ description: '', project_id: '', type: 'Banana' }) });
  assert.ok(bad.ok === false);
  for (const re of [/kind of report/, /project must be selected/, /description cannot be empty/]) assert.match((bad as any).reason, re);
  assert.equal(fake.commits, 0);
  assert.equal(fake.world.docs['/counters/inc_org1_2026'], undefined, 'no number was consumed');
});

test('createIncident: when the database refuses, the real error is logged, the person is told plainly, and no number is used', async () => {
  fake.uid = P.otherProj.uid; // an HSE officer of ANOTHER project
  const { value, errors } = await withErrors(() => createIncident({ actor: actor(P.otherProj), orgId: 'org1', content: content(), orgUsers }));
  assert.ok(value.ok === false);
  assert.equal((value as any).reason, describeIncidentError({ code: 'permission-denied' }));
  assert.match((value as any).reason, /The database refused this change/);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], '[INCIDENTS] create report failed');
  assert.deepEqual(Object.keys(errors[0][1] as object).sort(), ['actor', 'code', 'message', 'orgId', 'projectId']);
  assert.equal((errors[0][1] as any).code, 'permission-denied');
  assert.equal(fake.world.docs['/counters/inc_org1_2026'], undefined, 'the refused report consumed no number');
  assert.equal(Object.keys(fake.world.docs).filter(k => k.startsWith('/reports/')).length, 0);
});

test('createIncident: the next number continues from the counter, whoever made the last one', async () => {
  fake.world.seed('/counters/inc_org1_2026', { org_id: 'org1', year: 2026, value: 41 });
  const r = await make();
  assert.equal(r.number, 'INC-2026-0042');
  assert.equal(fake.world.docs['/counters/inc_org1_2026'].value, 42);
});

// ─── steps ────────────────────────────────────────────────────────────────

test('the whole route: report, review, triage, investigate, close, reopen, with the right people told at each step', async () => {
  const r = await make();
  const id = r.id;
  const told = async () => { await settle(); const t = fake.notifications.map(n => n.user_id).sort(); fake.notifications = []; return t; };
  await told();

  mustOk(await step(P.reviewer, id, 'start_review'), 'start_review');
  assert.equal(doc(id).status, 'under_review');
  assert.deepEqual(await told(), ['w']);

  mustOk(await step(P.reviewer, id, 'assign_investigation', { fields: TRIAGE }), 'assign');
  const afterTriage = doc(id);
  assert.deepEqual([afterTriage.status, afterTriage.classification, afterTriage.investigator_id], ['investigation', 'Moderate', 'creator']);
  assert.deepEqual([afterTriage.triage.by, afterTriage.triage.rca_required], ['rev', false]);
  assert.ok(afterTriage.triage.at instanceof Ts, 'the triage is stamped with the database\'s time');
  assert.deepEqual(await told(), ['creator', 'w']);

  mustOk(await step(P.creator, id, 'complete_investigation', { note: SUMMARY, fields: { root_cause: 'Human Error' } }), 'complete');
  assert.equal(doc(id).status, 'pending_closure');
  assert.deepEqual([doc(id).investigation.by, doc(id).investigation.summary, doc(id).root_cause], ['creator', SUMMARY, 'Human Error']);
  assert.deepEqual(await told(), ['app']);

  mustOk(await step(P.approver, id, 'close', { note: 'All actions verified on site' }), 'close');
  assert.equal(doc(id).status, 'closed');
  assert.deepEqual([doc(id).closure.by, doc(id).closure.note], ['app', 'All actions verified on site']);
  assert.deepEqual(await told(), ['creator', 'w']);

  mustOk(await step(P.approver, id, 'reopen', { note: 'New witness came forward' }), 'reopen');
  assert.equal(doc(id).status, 'investigation');
  assert.deepEqual(await told(), ['creator', 'w'], 'the manager who reopened it is not told; the reporter and the investigator are');
  const actions = doc(id).history.map((h: any) => h.action);
  assert.deepEqual(actions, ['create', 'start_review', 'assign_investigation', 'complete_investigation', 'close', 'reopen']);
  assert.ok(doc(id).stage_times.closed instanceof Ts && doc(id).stage_times.investigation instanceof Ts);
});

test('performIncidentStep: the engine refuses what is not allowed, and the database is never asked', async () => {
  const r = await make();
  const commits = fake.commits;
  const own = await step(P.worker, r.id, 'start_review');
  assert.ok(own.ok === false && /Your role \(WORKER\) cannot take for review/.test(own.reason));
  const reporterReviewer = await make({ who: P.reviewer });
  const self = await step(P.reviewer, reporterReviewer.id, 'start_review');
  assert.ok(self.ok === false && /You reported this, so someone else must review it/.test(self.reason));
  const skip = await step(P.approver, r.id, 'close');
  assert.ok(skip.ok === false && /not available while the report is submitted/.test(skip.reason));
  const missing = await step(P.approver, 'does-not-exist', 'cancel');
  assert.ok(missing.ok === false && missing.reason === 'This report no longer exists.');
  const nonote = await step(P.approver, r.id, 'cancel', { note: 'no' });
  assert.ok(nonote.ok === false && /A written note is required/.test(nonote.reason));
  assert.equal(fake.commits, commits + 1 /* the second make */, 'none of the refused steps wrote anything');
  assert.equal(doc(r.id).status, 'submitted');
});

test('performIncidentStep: a report from before the new system is read-only until it is upgraded', async () => {
  fake.world.seed('/reports/old1', { id: 'old1', org_id: 'org1', project_id: 'proj', reporter_id: 'w', type: 'Near Miss', status: 'submitted', description: 'Old report', audit_trail: [] });
  const commits = fake.commits;
  const r = await step(P.reviewer, 'old1', 'start_review');
  assert.ok(r.ok === false && r.reason === LEGACY_MESSAGE);
  assert.equal(fake.commits, commits);
  assert.equal(doc('old1').status, 'submitted');
});

test('performIncidentStep: a segregation override is allowed for an administrator, in writing, and is flagged', async () => {
  const mine = await make({ who: P.orgAdmin });
  const blocked = await step(P.orgAdmin, mine.id, 'start_review');
  assert.ok(blocked.ok === false && /As an administrator you can override this/.test(blocked.reason));
  const short = await step(P.orgAdmin, mine.id, 'start_review', { justification: 'short' });
  assert.ok(short.ok === false);
  const ok: any = await step(P.orgAdmin, mine.id, 'start_review', { justification: 'No other HSE person is on site this week' });
  mustOk(ok, 'override');
  assert.equal(ok.override, true);
  const last = doc(mine.id).history.at(-1);
  assert.deepEqual([last.action, last.override, last.justification], ['start_review', true, 'No other HSE person is on site this week']);
});

test('performIncidentStep: closing with linked actions still open needs an approver\'s written justification', async () => {
  const r = await make();
  await step(P.reviewer, r.id, 'start_review');
  await step(P.reviewer, r.id, 'assign_investigation', { fields: TRIAGE });
  await step(P.creator, r.id, 'complete_investigation', { note: SUMMARY });
  const context = { linkedActions: [{ status: 'IN_PROGRESS' }, { status: 'CLOSED' }] };
  const blocked = await step(P.approver, r.id, 'close', { context });
  assert.ok(blocked.ok === false && /1 linked action is not yet verified and closed\. Write a justification/.test(blocked.reason));
  assert.equal(doc(r.id).status, 'pending_closure');
  const passed: any = await step(P.approver, r.id, 'close', { context, justification: 'Tracked under ACT-2026-0007, due next week' });
  mustOk(passed, 'closed with a justification');
  assert.equal(passed.override, true);
  assert.equal(doc(r.id).history.at(-1).override, true);
  assert.equal(doc(r.id).status, 'closed');
});

test('performIncidentStep: a required root-cause analysis cannot be skipped', async () => {
  const r = await make();
  await step(P.reviewer, r.id, 'start_review');
  await step(P.reviewer, r.id, 'assign_investigation', { fields: { classification: 'Major', actual_severity: 3, potential_severity: 4, investigator_id: 'creator' } });
  assert.equal(doc(r.id).triage.rca_required, true);
  const none = await step(P.creator, r.id, 'complete_investigation', { note: SUMMARY, fields: { rca_id: 'rca-1' }, context: { rcaRecords: [] } });
  assert.ok(none.ok === false && /root-cause analysis \(RCA\) is required/.test(none.reason));
  const other = await step(P.creator, r.id, 'complete_investigation', { note: SUMMARY, fields: { rca_id: 'rca-1' }, context: { rcaRecords: [{ id: 'rca-1', report_id: 'another-report' }] } });
  assert.ok(other.ok === false, 'an RCA of another report does not count');
  const named = await step(P.creator, r.id, 'complete_investigation', { note: SUMMARY, context: { rcaRecords: [{ id: 'rca-1', report_id: r.id }] } });
  assert.ok(named.ok === false && /Choose the root-cause analysis/.test(named.reason), 'the RCA must be named');
  mustOk(await step(P.creator, r.id, 'complete_investigation', { note: SUMMARY, fields: { rca_id: 'rca-1' }, context: { rcaRecords: [{ id: 'rca-1', report_id: r.id }] } }), 'complete with the RCA');
  assert.equal(doc(r.id).investigation.rca_id, 'rca-1');
});

test('performIncidentStep: changing the investigator tells the new and the previous one', async () => {
  const r = await make();
  await step(P.reviewer, r.id, 'start_review');
  await step(P.reviewer, r.id, 'assign_investigation', { fields: TRIAGE });
  await settle(); fake.notifications = [];
  mustOk(await step(P.approver, r.id, 'reassign_investigator', { note: 'Moved to the night shift', fields: { investigator_id: P.receiver.id } }), 'reassign');
  await settle();
  const msgs = Object.fromEntries(fake.notifications.map(n => [n.user_id, n.message]));
  assert.match(msgs[P.receiver.id], /has a new investigator\. Reason: Moved to the night shift/);
  assert.match(msgs[P.creator.id], /was reassigned to another investigator\./);
  assert.equal(fake.notifications.length, 2);
  assert.deepEqual(doc(r.id).history.at(-1).changes, { investigator_id: { from: 'creator', to: 'receiver' } });
  assert.equal(fake.deniedNotifications.length, 0);
});

test('performIncidentStep: withdrawn by the reporter, acknowledged once by each person, notes added by anyone on staff', async () => {
  const r = await make();
  await settle(); fake.notifications = [];
  const w = await step(P.worker, r.id, 'withdraw', { note: 'Reported by mistake, wrong site' });
  mustOk(w, 'withdraw');
  assert.equal(doc(r.id).status, 'cancelled');
  await settle();
  assert.deepEqual(fake.notifications.map(n => n.user_id), [P.approver.id]);
  const again = await step(P.worker, r.id, 'add_note', { note: 'more' });
  assert.ok(again.ok === false, 'a cancelled report takes no more notes');

  const s = await make();
  mustOk(await step(P.creator, s.id, 'acknowledge', { note: '' }), 'ack');
  const twice = await step(P.creator, s.id, 'acknowledge', { note: '' });
  assert.ok(twice.ok === false && /already acknowledged/.test(twice.reason));
  mustOk(await step(P.receiver, s.id, 'acknowledge', { note: '' }), 'ack by another');
  assert.deepEqual(doc(s.id).acknowledgements.map((a: any) => a.user_id), ['creator', 'receiver']);
  mustOk(await step(P.receiver, s.id, 'add_note', { note: 'Photos are in the shared folder' }), 'note');
  assert.equal(doc(s.id).history.at(-1).action, 'add_note');
  assert.equal(doc(s.id).status, 'submitted', 'a note leaves the stage alone');
});

test('performIncidentStep: a change that got in first is never overwritten', async () => {
  const r = await make();
  const original = fake.world.commit.bind(fake.world);
  let raced = false;
  // between this person reading the report and writing their step, somebody else moves it along
  fake.world.commit = (uid: string, ops: any, now: number) => {
    if (!raced) {
      raced = true;
      const cur = doc(r.id);
      fake.world.docs[`/reports/${r.id}`] = {
        ...cur, status: 'under_review',
        history: [...cur.history, { action: 'start_review', from: 'submitted', stage: 'under_review', user_id: 'someone', user_name: 'x', role: 'HSE_OFFICER', timestamp: new Date(clock.now).toISOString() }],
      };
    }
    return original(uid, ops, now);
  };
  const { value, errors } = await withErrors(() => step(P.reviewer, r.id, 'start_review'));
  assert.ok(value.ok === false);
  assert.equal((value as any).reason, describeIncidentError({ code: 'permission-denied' }));
  assert.equal(doc(r.id).history.length, 2, 'only the first person\'s step is in the history');
  assert.equal(doc(r.id).history[1].user_id, 'someone');
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], '[INCIDENTS] step "start_review" failed');
  assert.deepEqual([(errors[0][1] as any).from, (errors[0][1] as any).reportId, (errors[0][1] as any).code], ['submitted', r.id, 'permission-denied']);
  // and the second person, now looking at the fresh report, is told it is already under review
  fake.world.commit = original;
  const again = await step(P.approver, r.id, 'start_review');
  assert.ok(again.ok === false && /not available while the report is under review/.test(again.reason));
});

test('notifications: a refused notification never fails the step, and is reported on the console', async () => {
  const r = await make();
  await settle(); fake.notifications = [];
  const original = fake.world.commit.bind(fake.world);
  fake.world.commit = (uid: string, ops: any, now: number) => (ops.some((o: any) => String(o.path).startsWith('/notifications/')) ? { ok: false, op: ops[0], why: 'forced refusal' } : original(uid, ops, now));
  const { value, errors } = await withErrors(async () => { const out = await step(P.reviewer, r.id, 'start_review'); await settle(); await settle(); return out; });
  assert.ok(value.ok === true, 'the step itself went through');
  assert.equal(doc(r.id).status, 'under_review');
  assert.ok(errors.some(e => String(e[0]).includes('[notifications] write failed')), 'the failure is on the console');
  assert.equal(fake.deniedNotifications.length >= 1, true);
  // a planner that throws is caught too
  const out = await withErrors(async () => { await notifyAfter({ org_id: 'org1', reporter_id: 'w' } as any, 'start_review', 'under_review', 'x', null as any); });
  assert.ok(out.errors.some(e => String(e[0]).includes('[INCIDENTS] notification failed')));
});

// ─── the live list ────────────────────────────────────────────────────────

test('subscribeIncidents: an organisation-wide list, a project-limited list, and nothing for a person with no projects', async () => {
  fake.world.seed('/reports/a', { org_id: 'org1', project_id: 'proj', number: 'INC-2026-0001' });
  fake.world.seed('/reports/b', { org_id: 'org1', project_id: 'other', number: 'INC-2026-0002' });
  fake.world.seed('/reports/c', { org_id: 'org2', project_id: 'proj', number: 'INC-2026-0001' });
  const collect = (scope: Parameters<typeof subscribeIncidents>[0]) => { let got: any[] = []; const off = subscribeIncidents(scope, l => { got = l; }, () => {}); off(); return got; };
  assert.deepEqual(collect({ orgId: 'org1', projectIds: null }).map(r => r.id).sort(), ['a', 'b']);
  assert.deepEqual(collect({ orgId: 'org1', projectIds: ['proj'] }).map(r => r.id), ['a']);
  assert.deepEqual(collect({ orgId: 'org1', projectIds: ['proj', 'other'] }).map(r => r.id).sort(), ['a', 'b']);
  assert.deepEqual(collect({ orgId: 'org1', projectIds: [] }), []);
  assert.deepEqual(collect({ orgId: 'org2', projectIds: null }).map(r => r.id), ['c']);
  // each report carries its document id
  assert.equal(collect({ orgId: 'org1', projectIds: ['proj'] })[0].number, 'INC-2026-0001');
});

// ─── plain language for every error ───────────────────────────────────────

test('describeIncidentError: every kind of failure is explained in a sentence a person can act on', () => {
  const say = (code?: string) => describeIncidentError(code === undefined ? new Error('boom') : { code });
  assert.match(say('permission-denied'), /Usual causes: someone else changed this report a moment ago.*device clock is more than 10 minutes wrong.*Firestore rules/);
  assert.match(say('aborted'), /Another change got in first/);
  for (const c of ['unavailable', 'deadline-exceeded', 'failed-precondition']) assert.match(say(c), /live connection/, c);
  assert.match(say('not-found'), /no longer exists/);
  assert.match(say('resource-exhausted'), /server is busy/);
  assert.match(say('something-else'), /\[INCIDENTS\]/);
  assert.match(say(), /\[INCIDENTS\]/);
  assert.match(describeIncidentError(null), /\[INCIDENTS\]/);
});

test('logIncidentError: the real code and message go to the console with what was attempted', async () => {
  const { errors } = await withErrors(async () => { logIncidentError('step "x"', { code: 'permission-denied', message: 'Missing or insufficient permissions.' }, { reportId: 'r9' }); logIncidentError('plain', 'a string'); });
  assert.deepEqual(errors[0], ['[INCIDENTS] step "x" failed', { code: 'permission-denied', message: 'Missing or insufficient permissions.', reportId: 'r9' }]);
  assert.equal(errors[1][0], '[INCIDENTS] plain failed');
});

// ─── private injury details ───────────────────────────────────────────────

const INJURY = { person_name: 'Omar Test', designation: 'Rigger', nature_of_injury: 'Sprain', body_part_affected: 'Ankle', treatment_given: 'Ice pack' };
const injuryContent = (extra: Record<string, unknown> = {}) => ({ type: 'Lost Time Injury (LTI)', details: { ...INJURY, ...extra } });

test('createIncident: who was injured goes to a private document in the same transaction, and not into the report', async () => {
  const r = await make({ over: injuryContent({ extra_note: 'stays in the report' }) });
  assert.deepEqual(fake.world.docs[`/report_private/${r.id}`], { org_id: 'org1', project_id: 'proj', report_id: r.id, reporter_id: 'w', injury: INJURY });
  for (const k of PRIVATE_DETAIL_KEYS) assert.equal(k in r.details, false, `${k} is not in the report`);
  assert.equal(r.details.extra_note, 'stays in the report');
  assert.equal(fake.world.docs['/counters/inc_org1_2026'].value, 1);
  // a report with no injury section has no private document
  const near = await make();
  assert.equal(fake.world.docs[`/report_private/${near.id}`], undefined);
  // the guided wizard's answers are moved too
  fake.uid = P.worker.uid;
  const w = await createIncident({ actor: actor(P.worker), orgId: 'org1', content: wizardToContent({ incident_type: 'Lost Time Injury', project_id: 'proj', description: 'Slipped on the stairs', injured_person: 'Lena', injury_type: 'Cut', body_part: 'Hand' }), orgUsers });
  assert.ok(w.ok === true, w.ok === false ? w.reason : '');
  const wid = (w as any).report.id;
  assert.deepEqual(fake.world.docs[`/report_private/${wid}`].injury, { injured_person: 'Lena', injury_type: 'Cut', body_part: 'Hand' });
  for (const k of ['injured_person', 'injury_type', 'body_part']) assert.equal(k in (w as any).report.details, false, k);
  await settle();
  assert.equal(fake.deniedNotifications.length, 0);
});

test('createIncident: the report and its private document exist together or not at all', async () => {
  const original = fake.world.commit.bind(fake.world);
  fake.world.commit = (uid: string, ops: any, now: number) => (ops.some((o: any) => String(o.path).startsWith('/report_private/')) ? { ok: false, op: ops[0], why: 'forced refusal' } : original(uid, ops, now));
  fake.uid = P.worker.uid;
  const { value } = await withErrors(() => createIncident({ actor: actor(P.worker), orgId: 'org1', content: content(injuryContent()), orgUsers }));
  assert.ok(value.ok === false);
  assert.equal(Object.keys(fake.world.docs).filter(k => k.startsWith('/reports/') || k.startsWith('/report_private/')).length, 0, 'nothing was written');
  assert.equal(fake.world.docs['/counters/inc_org1_2026'], undefined, 'and no number was used');
});

test('readInjuryDetails: the reporter and HSE staff read it, nobody else; a report with none says so', async () => {
  const r = await make({ over: injuryContent() });
  const as = async (p: Person) => { fake.uid = p.uid; return readInjuryDetails(r.id); };
  assert.deepEqual(await as(P.worker), { state: 'ready', injury: INJURY });
  for (const p of [P.reviewer, P.approver, P.orgAdmin, P.admin]) assert.deepEqual(await as(p), { state: 'ready', injury: INJURY }, p.role);
  for (const p of [P.viewer, P.creator, P.receiver, P.outsider, P.otherProj]) assert.deepEqual(await as(p), { state: 'restricted' }, `${p.role} is refused`);
  // once the report names an investigator, that person can read it
  await step(P.reviewer, r.id, 'start_review');
  await step(P.reviewer, r.id, 'assign_investigation', { fields: TRIAGE });
  assert.deepEqual(await as(P.creator), { state: 'ready', injury: INJURY }, 'the investigator');
  const near = await make();
  fake.uid = P.worker.uid;
  assert.deepEqual(await readInjuryDetails(near.id), { state: 'none' });
});

test('readInjuryDetails: a failure that is not a refusal is reported as one, and logged', async () => {
  const r = await make({ over: injuryContent() });
  fake.world.canRead = () => { throw Object.assign(new Error('network down'), { code: 'unavailable' }); };
  const { value, errors } = await withErrors(() => readInjuryDetails(r.id));
  assert.deepEqual(value, { state: 'error', reason: describeIncidentError({ code: 'unavailable' }) });
  assert.equal(errors[0][0], '[INCIDENTS] read injury details failed');
});
