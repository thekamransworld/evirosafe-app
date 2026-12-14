// The pieces of useInspectionsController that need no React (the helpers), and the hook itself rendered once on the server
// (effects do not run there): its callbacks are then driven against the in-memory database whose every write is judged by
// the generated rules, the same way the service tests do.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

import { fake } from './helpers/fakeFirestore';
import { MIN, PEOPLE, T0, actorOf, answersOf, content, newInspWorld } from './helpers/inspectionFixtures';
import { isLegacyRecord, orgUsersOf, splitRecords, useInspectionsController, type InspectionsController } from '../src/hooks/useInspectionsController';
import type { InspectionDoc } from '../src/lib/inspections/engine';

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

const settle = () => new Promise(r => setTimeout(r, 0));
const toasts = () => { const t = { ok: [] as string[], bad: [] as string[], success(m: string) { t.ok.push(m); }, error(m: string) { t.bad.push(m); } }; return t; };

function mount(over: Record<string, unknown> = {}) {
  const t = toasts();
  let ctl!: InspectionsController;
  const deps: any = {
    actor: actorOf(PEOPLE.conductor), orgId: 'org1', projectIds: null, identityReady: true,
    inspectionList: [], setInspectionList: () => {}, usersList: Object.values(PEOPLE).map(p => ({ id: p.id, org_id: p.org, role: p.role, name: p.name, status: 'active', project_ids: p.projects })),
    toast: t, ...over,
  };
  const Probe = () => { ctl = useInspectionsController(deps); return null; };
  renderToString(createElement(Probe));
  return { ctl, t };
}

// ─── helpers ──────────────────────────────────────────────────────────────

test('orgUsersOf: the people as the engine and the notification planner see them', () => {
  const out = orgUsersOf([{ id: 'u1', org_id: 'org1', role: 'WORKER', name: 'A', status: 'active', project_ids: ['p'], email: 'x@example.test' } as any]);
  assert.deepEqual(out, [{ id: 'u1', org_id: 'org1', role: 'WORKER', name: 'A', project_ids: ['p'], status: 'active' }]);
  assert.deepEqual(orgUsersOf(undefined as any), []);
});

test('splitRecords: numbered records, old ones nobody has upgraded, and old ones a numbered record already copies', () => {
  const list: InspectionDoc[] = [
    { id: 'n1', number: 'INS-2026-0001', status: 'closed' },
    { id: 'n2', number: 'INS-2026-0002', status: 'closed', legacy_id: 'old2' },
    { id: 'old1', status: 'Ongoing' },
    { id: 'old2', status: 'Closed' },
    { id: 'old3', status: 'Draft' },
  ];
  const s = splitRecords(list);
  assert.deepEqual(s.records.map(r => r.id), ['n1', 'n2']);
  assert.deepEqual(s.legacy.map(r => r.id), ['old1', 'old3'], 'old2 is copied by n2, so it is not listed twice');
  assert.equal(s.upgradedLegacy, 1);
  assert.equal(isLegacyRecord({ number: 'INS-2026-0001' }), false);
  assert.equal(isLegacyRecord({}), true);
  assert.deepEqual(splitRecords(undefined as any), { records: [], legacy: [], upgradedLegacy: 0 });
});

// ─── the hook, rendered once ──────────────────────────────────────────────

test('the hook: nothing is done before the identity is known; the person is told', async () => {
  const { ctl, t } = mount({ actor: null, orgId: null, identityReady: false });
  assert.equal(ctl.inspectionsReady, false);
  const made = await ctl.handleCreateRecord(content());
  const step = await ctl.handleRecordStep('x', 'start');
  const saved = ctl.handleSaveRecord('x', { answers: {} });
  assert.ok(made.ok === false && step.ok === false && saved.ok === false);
  assert.deepEqual(t.bad, Array(3).fill('Still checking who you are. Wait a moment and try again.'), 'a click is never silent: the person is told each time');
  assert.deepEqual(ctl.stepsFor('x'), []);
  assert.equal(fake.commits, 0);
});

test('the hook: create, start, save, submit, each through the service; every outcome reaches the person', async () => {
  const planner = mount({ actor: actorOf(PEOPLE.planner) });
  fake.uid = PEOPLE.planner.uid;
  const made = await planner.ctl.handleCreateRecord(content());
  assert.ok(made.ok === true);
  assert.deepEqual(planner.t.ok, ['INS-2026-0001 created.']);
  const id = (made as any).inspection.id;

  clock.now += 10 * MIN; fake.serverNow = clock.now;
  const mine = () => fake.world.docs[`/inspections/${id}`];
  const cond = (list: any[]) => mount({ actor: actorOf(PEOPLE.conductor), inspectionList: list });
  fake.uid = PEOPLE.conductor.uid;
  let c = cond([{ ...mine(), id }]);
  const started = await c.ctl.handleRecordStep(id, 'start', { note: 'a note that is long enough' });
  assert.ok(started.ok === true, started.ok === false ? started.reason : '');
  assert.equal(mine().status, 'in_progress');

  clock.now += MIN; fake.serverNow = clock.now;
  c = cond([{ ...mine(), id }]);
  const options = c.ctl.stepsFor(id);
  assert.ok(options.some(o => o.id === 'submit'), 'the screen is shown the submit step with its blocking reason');
  const saved = c.ctl.handleSaveRecord(id, { answers: answersOf('pass') });
  assert.ok(saved.ok === true && saved.changed === true);
  assert.equal(await (saved as any).synced, true);
  assert.equal(Object.keys(mine().answers).length, 3);

  clock.now += MIN; fake.serverNow = clock.now;
  c = cond([{ ...mine(), id }]);
  const submitted = await c.ctl.handleRecordStep(id, 'submit');
  assert.ok(submitted.ok === true);
  assert.equal(mine().status, 'submitted');

  // a refusal is toasted, with the engine's reason
  c = cond([{ ...mine(), id }]);
  const refused = await c.ctl.handleRecordStep(id, 'start');
  assert.ok(refused.ok === false);
  assert.equal(c.t.bad.length, 1);
  assert.equal(c.t.bad[0], (refused as any).reason);
  await settle();
});

test('the hook: saving an unloaded record is refused; an answer the server later refuses is not lost silently', async () => {
  const maker = mount({ actor: actorOf(PEOPLE.conductor) });
  fake.uid = PEOPLE.conductor.uid;
  const made: any = await maker.ctl.handleCreateRecord(content(), 'in_progress'); // started at once: its maker is the conductor
  assert.ok(made.ok === true, made.reason);
  const id = made.inspection.id;
  fake.uid = PEOPLE.conductor.uid;
  const held = { ...fake.world.docs[`/inspections/${id}`], id };
  const c = mount({ actor: actorOf(PEOPLE.conductor), inspectionList: [held] });
  const missing = c.ctl.handleSaveRecord('nope', { answers: { i1: { value: 'pass' } } });
  assert.ok(missing.ok === false && /not loaded/.test(missing.reason));
  assert.equal(c.t.bad.length, 1);

  // someone else cancels it; this device still holds the old copy and saves an answer
  fake.uid = PEOPLE.approver.uid;
  clock.now += 10 * MIN; fake.serverNow = clock.now;
  const stale = mount({ actor: actorOf(PEOPLE.approver) });
  const cancelled = await stale.ctl.handleRecordStep(id, 'cancel', { note: 'the plan changed' });
  assert.ok(cancelled.ok === true, cancelled.ok === false ? cancelled.reason : '');
  fake.uid = PEOPLE.conductor.uid;
  const orig = console.error; console.error = () => {};
  try {
    const r = c.ctl.handleSaveRecord(id, { answers: { i1: { value: 'pass' } } });
    assert.ok(r.ok === true);
    assert.equal(await (r as any).synced, false);
    await settle();
  } finally { console.error = orig; }
  assert.ok(c.t.bad.some(m => /did not accept a saved answer/.test(m)), 'the person is told');
});

test('the hook: a save is compared with what the screen last wrote, not with a list that is a moment behind', async () => {
  const maker = mount({ actor: actorOf(PEOPLE.conductor) });
  fake.uid = PEOPLE.conductor.uid;
  const made: any = await maker.ctl.handleCreateRecord(content(), 'in_progress');
  assert.ok(made.ok === true, made.reason);
  const id = made.inspection.id;
  const answer = (value: string) => ({ answers: { i1: { value } }, findings: [] });
  const first: any = mount({ inspectionList: [{ ...fake.world.docs[`/inspections/${id}`], id }] }).ctl.handleSaveRecord(id, answer('pass'));
  await first.synced;
  const c = mount({ inspectionList: [{ ...fake.world.docs[`/inspections/${id}`], id }] }); // this list stays at "pass"
  await (c.ctl.handleSaveRecord(id, answer('fail'), answer('pass')) as any).synced;
  await (c.ctl.handleSaveRecord(id, answer('pass'), answer('fail')) as any).synced;
  assert.equal((fake.world.docs[`/inspections/${id}`] as any).answers.i1.value, 'pass');
});
