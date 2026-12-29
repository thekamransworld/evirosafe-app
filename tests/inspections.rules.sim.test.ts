// The generated INSPECTIONS rules, run through the in-repo Firestore rules interpreter. Three things are proved:
//   1. the rules equal the engine: for every stage x kind x step x role x relation x justification x note x readiness,
//      the database accepts exactly what the engine accepts (for every check the database can make at all);
//   2. a record travels its whole route with the writes the app will make, and a finding becomes an action in one
//      commit that both rule sets accept;
//   3. forged writes are refused: skipped stages, rewritten history, client clocks, other people's signatures,
//      invented or reused numbers, deletes, and writes by the wrong person.
// What the database cannot check (it cannot loop over a checklist) is tested as an explicit, documented limit.
// The INSPECTIONS block is not in firestore.rules yet: it is built here from the model, on top of every other section.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as M from '../src/lib/inspections/model';
import { prepareTransition } from '../src/lib/inspections/engine';
import { planFindingActions, planTransitionWrite } from '../src/lib/inspections/writes';
import { SERVER_TIME, applyUpdate, resolveSentinels } from '../src/lib/shared/writes';
import { Ts } from './helpers/rulesSim';
import {
  ITEMS, PEOPLE, ROLES, SCORE_PASS, T0, H, MIN, DAY, actorOf, answersOf, attemptStep, createInspection, docAt, inspRules, mk,
  newInspWorld, person, recordAt, resolver, saveInspection, stepInspection, worldAllRoles, worldWith, type Person,
} from './helpers/inspectionFixtures';
// @ts-ignore (plain .mjs, no types)
import { ENFORCED_GATES, NOT_ENFORCED_GATES, START_MARK, END_MARK, buildInspectionsRules } from '../scripts/inspections-rules-lib.mjs';

// ─── the rules of the house, in plain lists (not read from the model) ──────

const STAFF_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD'];
const REVIEWERS_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'CUSTOM_SITE_LEAD'];
const OVERRIDERS_LIST = ['ADMIN', 'ORG_ADMIN'];
const KINDS = ['inspection', 'audit', 'quick'];
const STAGES = ['scheduled', 'in_progress', 'submitted', 'closed', 'cancelled'];
const APPLIES: Record<string, string[]> = {
  start: ['inspection', 'audit'], reassign: ['inspection', 'audit'], submit: ['inspection', 'audit'], complete: ['quick'], hand_over: ['quick'],
  send_back: ['inspection', 'audit', 'quick'], close: ['inspection', 'audit'], review_close: ['quick'], cancel: ['inspection', 'audit', 'quick'],
  reopen: ['inspection', 'audit'], add_note: ['inspection', 'audit', 'quick'],
};
const CONDUCTOR_ROLES: Record<string, string[]> = { inspection: REVIEWERS_LIST, audit: REVIEWERS_LIST, quick: STAFF_LIST };
const CREATE_STAGES: Record<string, string[]> = { inspection: ['scheduled', 'in_progress'], audit: ['scheduled', 'in_progress'], quick: ['in_progress'] };

// Cost, as the interpreter counts it. Firestore allows 1,000 expression evaluations per request and 20 document reads per
// batch. A commit that writes ONE record (a step, a save, a record with its counter) is held to 1,000 in total; a commit
// of several records (a submission with its actions) is judged write by write, because Firestore does not say whether a
// batch counts as one request. That is UNVERIFIED and listed as an open risk in docs/INSPECTIONS_SYSTEM.md.
let maxEvalsSingle = 0;
let maxAccess = 0;
const maxOp: Record<string, number> = {};
const track = (w: any, several = false) => {
  if (!several) maxEvalsSingle = Math.max(maxEvalsSingle, w.lastStats?.evals ?? 0);
  maxAccess = Math.max(maxAccess, w.lastStats?.accessCalls ?? 0);
  for (const [k, v] of Object.entries(w.profile ?? {})) maxOp[k] = Math.max(maxOp[k] ?? 0, Number(v));
};
const ok = (r: any, what: string) => { assert.ok(r && r.ok === true, `${what}: ${r && r.ok === false ? r.why : 'no commit was made'}`); };
const refused = (r: any, what: string) => { assert.ok(r && r.ok === false, `${what}: it should have been refused`); };
const later = (clk: { now: number }) => ({ now: clk.now + H });

// ─── 1. the rules equal the engine ─────────────────────────────────────────

test('the rules equal the engine: every stage x kind x step x role x relation x justification x note x readiness', () => {
  const w = worldAllRoles();
  const now = T0 + 10 * MIN;
  let compared = 0;
  let accepted = 0;
  const mismatches: string[] = [];
  for (const stage of STAGES) for (const kind of KINDS) for (const step of Object.keys(APPLIES)) {
    const readiness = ['submit', 'complete', 'hand_over'].includes(step) ? [true, false] : [true];
    // the quick-check steps turn on whether there is a finding
    const findingCases = ['complete', 'hand_over', 'review_close'].includes(step) ? [false, true] : [false];
    for (const ready of readiness) for (const found of findingCases) {
      const before = docAt(kind, stage, ready);
      if (found) {
        before.findings = [{ id: 'f1', item_id: 'i2', description: 'Guardrail missing', risk: 'High', owner_id: 'o', due_date: '2026-11-30' }];
        if (ready) before.answers = { ...before.answers, i2: { value: 'fail' } };
      }
      for (const role of ROLES) for (const rel of ['conductor', 'other'] as const) for (const j of [undefined, 'because the conductor is on leave']) for (const note of ['', 'because of the weather today']) {
        w.docs['/inspections/a'] = before;
        const who = person(role, rel);
        const r = attemptStep(w, who, 'a', step as any, { now }, { note, justification: j, fields: { conductor_id: 'new-one' } });
        compared++;
        if (r.engineOk) accepted++;
        if (r.commit.ok !== r.engineOk) {
          mismatches.push(`${found ? 'finding/' : ''}${stage}/${kind}/${step}/${role}/${rel}/${j ? 'just' : 'nojust'}/${note ? 'note' : 'nonote'}/${ready ? 'ready' : 'blank'}: engine ${r.engineOk ? 'accepts' : 'refuses'}, rules ${r.commit.ok ? 'accept' : 'refuse (' + (r.commit as any).why + ')'}`);
        }
        track(w);
      }
    }
  }
  assert.deepEqual(mismatches.slice(0, 8), [], `${mismatches.length} of ${compared} differ`);
  assert.equal(compared, STAGES.length * KINDS.length * (Object.keys(APPLIES).length + 8) * ROLES.length * 2 * 2 * 2);
  assert.ok(accepted > 500, `only ${accepted} were accepted: the test would be vacuous`);
});

// ─── 2. the whole route ────────────────────────────────────────────────────

test('a record travels the whole route and every write the app makes is accepted', () => {
  const w = newInspWorld();
  const clk = { now: T0 };
  const { planner, conductor, approver, reviewer } = PEOPLE;
  const made = createInspection(w, planner, clk, {}, 'scheduled');
  ok(made.commit, 'create');
  track(w);
  const id = made.id;
  const path = `/inspections/${id}`;
  assert.equal(w.docs[path].number, 'INS-2026-0001');
  assert.equal(w.docs[path].status, 'scheduled');
  assert.deepEqual(w.docs['/counters/ins_org1_2026'], { org_id: 'org1', year: 2026, value: 1 });
  const go = (who: Person, step: any, o?: any) => {
    clk.now += H;
    const r = stepInspection(w, who, id, step, clk, o);
    assert.ok(r.commit, `${step}: the engine refused (${(r.engine as any).reason})`);
    ok(r.commit, step);
    track(w);
  };
  const save = (next: any) => {
    clk.now += MIN;
    const r = saveInspection(w, conductor, id, next, clk);
    assert.ok(r.commit, `save: ${(r.engine as any).reason ?? 'nothing changed'}`);
    ok(r.commit, 'save');
    track(w);
  };
  go(conductor, 'start');
  save({ answers: { i1: { value: 'pass' } } });
  save({ answers: { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'na', note: 'no extinguisher on this floor' } } });
  go(conductor, 'submit', { note: 'finished' });
  assert.equal(w.docs[path].score.percent, 100);
  go(approver, 'send_back', { note: 'please add a photo of level 2' });
  save({ answers: { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'pass' } } });
  go(conductor, 'submit');
  go(reviewer, 'add_note', { note: 'the client representative was present' });
  go(approver, 'close');
  assert.equal(w.docs[path].closure.by, 'app');
  go(approver, 'reopen', { note: 'the client asked for another look' });
  go(approver, 'cancel', { note: 'the client withdrew the request' });
  assert.equal(w.docs[path].status, 'cancelled');
  assert.equal(w.docs[path].history.length, 9, 'create, start, submit, send back, submit, note, close, reopen, cancel');
  // nothing leaves cancelled, for anyone
  for (const p of Object.values(PEOPLE)) for (const step of Object.keys(APPLIES)) {
    refused(attemptStep(w, p, id, step as any, later(clk), { justification: 'a long enough justification', fields: { conductor_id: 'zz' } }).commit, `${p.role} ${step} on a cancelled record`);
  }
});

test('a quick check travels its route: a worker makes it, records it and completes it', () => {
  const w = newInspWorld();
  const clk = { now: T0 };
  const made = createInspection(w, PEOPLE.worker, clk, { kind: 'quick', due_date: undefined, conductor_id: undefined }, 'in_progress');
  ok(made.commit, 'a worker starts a quick check');
  const id = made.id;
  assert.equal(w.docs[`/inspections/${id}`].number, 'CHK-2026-0001');
  assert.equal(w.docs[`/inspections/${id}`].conductor_id, 'w');
  clk.now += MIN;
  const s = saveInspection(w, PEOPLE.worker, id, { answers: answersOf('pass') }, clk);
  assert.ok(s.commit);
  ok(s.commit, 'the worker records it');
  clk.now += MIN;
  const c = stepInspection(w, PEOPLE.worker, id, 'complete', clk, { note: undefined });
  assert.ok(c.commit, (c.engine as any).reason);
  ok(c.commit, 'the worker completes it');
  assert.equal(w.docs[`/inspections/${id}`].status, 'closed');
  assert.equal(w.docs[`/inspections/${id}`].closure.by, 'w');
  track(w);
  // a second one is numbered CHK-2026-0002, and nobody can review a quick check
  const second = createInspection(w, PEOPLE.worker, later(clk), { kind: 'quick', due_date: undefined, conductor_id: undefined }, 'in_progress');
  ok(second.commit, 'a second quick check');
  assert.equal(w.docs[`/inspections/${second.id}`].number, 'CHK-2026-0002');
  refused(attemptStep(w, PEOPLE.approver, second.id, 'close', later(clk), {}).commit, 'a quick check is not reviewed');
});

test('a finding becomes an action: the inspection, the action and the actions counter are accepted in one commit', () => {
  const w = newInspWorld();
  const clk = { now: T0 };
  const { planner, conductor } = PEOPLE;
  const made = createInspection(w, planner, clk, {}, 'scheduled');
  const id = made.id;
  const path = `/inspections/${id}`;
  clk.now += H;
  ok(stepInspection(w, conductor, id, 'start', clk).commit, 'start');
  const finding = { id: 'f1', item_id: 'i2', description: 'Guardrail missing on level 2', risk: 'High', owner_id: 'owner1', due_date: '2026-11-30' };
  clk.now += H;
  const saved = saveInspection(w, conductor, id, { answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [finding] }, clk);
  ok(saved.commit, 'save a failed item and its finding');
  clk.now += H;
  const before = w.docs[path];
  const doc = { ...before, id };
  const r = prepareTransition({ doc, step: 'submit', actor: actorOf(conductor), now: clk.now, note: 'done' });
  assert.ok(r.ok === true);
  if (r.ok !== true) return;
  const plan = planFindingActions({ doc, actor: actorOf(conductor), findings: r.actions, year: 2026, startN: 1, ids: ['act1'], now: clk.now });
  assert.ok(plan.ok === true);
  if (plan.ok !== true) return;
  const after = applyUpdate(before, planTransitionWrite(doc, r, plan.links).update, resolver(clk.now));
  const batch = (withCounter: boolean) => [
    ...(withCounter ? [{ kind: 'set' as const, path: '/counters/act_org1_2026', data: { org_id: 'org1', year: 2026, value: plan.counterValue } }] : []),
    { kind: 'set' as const, path: '/actions/act1', data: resolveSentinels(plan.actions[0].action, resolver(clk.now)) },
    { kind: 'update' as const, path, data: after },
  ];
  refused(w.commit(conductor.uid, batch(false), clk.now), 'an action numbered without the actions counter moving');
  const res = w.commit(conductor.uid, batch(true), clk.now);
  ok(res, 'submit with an action');
  track(w, true);
  assert.equal(w.docs[path].findings[0].action_id, 'act1');
  assert.equal(w.docs[path].findings[0].action_ref, 'ACT-2026-0001');
  assert.equal(w.docs['/actions/act1'].source.ref, 'INS-2026-0001');
  assert.equal(w.docs['/actions/act1'].source.type, 'inspection');
  assert.equal(w.docs['/actions/act1'].priority, 'high');
});

// ─── 3. numbers ────────────────────────────────────────────────────────────

test('numbers: the number is the counter value, four digits at least, and cannot be invented or reused', () => {
  for (const n of [1, 2, 9, 10, 11, 99, 100, 101, 999, 1000, 1234, 9999, 10000, 12345]) {
    const w = newInspWorld();
    if (n > 1) w.docs['/counters/ins_org1_2026'] = { org_id: 'org1', year: 2026, value: n - 1 };
    const made = createInspection(w, PEOPLE.planner, { now: T0 }, {}, 'scheduled');
    ok(made.commit, `the ${n}th inspection`);
    assert.equal(w.docs[`/inspections/${made.id}`].number, M.formatNumber('inspection', 2026, n), `n = ${n}`);
  }
  const forged = (what: string, tweak: (rec: any, counter: any) => void, over: Record<string, unknown> = {}) => {
    const w = newInspWorld();
    w.docs['/counters/ins_org1_2026'] = { org_id: 'org1', year: 2026, value: 4 };
    refused(createInspection(w, PEOPLE.planner, { now: T0 }, over, 'scheduled', tweak).commit, what);
  };
  forged('an invented number', rec => { rec.number = 'INS-2026-0099'; });
  forged('the number of an earlier record', rec => { rec.number = 'INS-2026-0004'; });
  forged('another kind\'s prefix', rec => { rec.number = 'AUD-2026-0005'; });
  forged('another year in the number', rec => { rec.number = 'INS-2025-0005'; });
  forged('a number without its padding', rec => { rec.number = 'INS-2026-5'; });
  forged('a number with the wrong padding', rec => { rec.number = 'INS-2026-00005'; });
  forged('the counter not moved', (_r, c) => { c.value = 4; });
  forged('the counter moved by two', (_r, c) => { c.value = 6; });
  forged('the counter moved by two, and the number following it', (rec, c) => { c.value = 6; rec.number = 'INS-2026-0006'; });
  forged('the counter going backwards', (rec, c) => { c.value = 3; rec.number = 'INS-2026-0003'; });
  forged('a year that is not the counter\'s year', rec => { rec.inspection_year = 2025; rec.number = 'INS-2025-0005'; });
  forged('a year far away', rec => { rec.inspection_year = 2030; rec.number = 'INS-2030-0005'; });
  // each kind has its own counter and its own prefix
  const w = newInspWorld();
  const a = createInspection(w, PEOPLE.planner, { now: T0 }, { kind: 'audit' }, 'scheduled');
  ok(a.commit, 'an audit');
  assert.equal(w.docs[`/inspections/${a.id}`].number, 'AUD-2026-0001');
  const i = createInspection(w, PEOPLE.planner, { now: T0 }, {}, 'scheduled');
  assert.equal(w.docs[`/inspections/${i.id}`].number, 'INS-2026-0001', 'the inspection counter is not the audit counter');
  assert.deepEqual(Object.keys(w.docs).filter(k => k.startsWith('/counters/')).sort(), ['/counters/aud_org1_2026', '/counters/ins_org1_2026']);
});

// ─── new records ───────────────────────────────────────────────────────────

test('new records: who may create which kind, in which stage, for whom', () => {
  let checked = 0;
  let accepted = 0;
  for (const role of ROLES) for (const kind of KINDS) for (const status of ['scheduled', 'in_progress', 'closed']) for (const forSelf of [true, false]) {
    const p = mk(`id-${role}`, role);
    const w = worldWith([p, PEOPLE.conductor]);
    const r = createInspection(w, p, { now: T0 }, { kind, due_date: kind === 'quick' ? undefined : '2026-11-20' }, status as any, rec => {
      rec.conductor_id = forSelf ? p.id : 'conductor';
    }, false);
    const want = CONDUCTOR_ROLES[kind].includes(role) && CREATE_STAGES[kind].includes(status) && (kind === 'quick' || status === 'in_progress' ? forSelf : true);
    assert.equal(r.commit.ok, want, `${role} creating a ${kind} as ${status} ${forSelf ? 'for themselves' : 'for someone else'}`);
    checked++;
    if (want) accepted++;
  }
  assert.equal(checked, ROLES.length * KINDS.length * 3 * 2);
  assert.ok(accepted > 40);
});

test('forged writes: a new record that is not what the app would write is refused', () => {
  const control = createInspection(newInspWorld(), PEOPLE.planner, { now: T0 }, {}, 'scheduled');
  ok(control.commit, 'control');
  const attacks: Array<[string, (r: any) => void]> = [
    ['an extra field', r => { r.evil = true; }],
    ['a score already set', r => { r.score = { percent: 100 }; }],
    ['a submission already signed', r => { r.submission = { by: 'planner', at: SERVER_TIME }; }],
    ['a required field missing', r => { delete r.title; }],
    ['the creator named as someone else', r => { r.creator_id = 'someone-else'; }],
    ['answers already filled in', r => { r.answers = { i1: { value: 'pass' } }; }],
    ['findings already present', r => { r.findings = [{ id: 'f1' }]; }],
    ['a two-entry history', r => { r.history = [r.history[0], r.history[0]]; }],
    ['a history entry for someone else', r => { r.history[0].user_id = 'someone-else'; }],
    ['a history entry claiming another role', r => { r.history[0].role = 'ADMIN'; }],
    ['a history entry that is not a creation', r => { r.history[0].action = 'close'; }],
    ['created already closed', r => { r.status = 'closed'; r.history[0].stage = 'closed'; r.history[0].from = 'closed'; r.stage_times = { closed: SERVER_TIME }; }],
    ['no title', r => { r.title = ''; }],
    ['a very long title', r => { r.title = 'x'.repeat(201); }],
    ['no project', r => { r.project_id = ''; }],
    ['no checklist', r => { r.items = []; }],
    ['checklist items that are not a list', r => { r.items = 'abc'; }],
    ['too many checklist items', r => { r.items = Array.from({ length: 201 }, (_, i) => ({ id: `x${i}`, text: 'a' })); }],
    ['no due date on an inspection', r => { delete r.due_date; }],
    ['a due date that is not a date', r => { r.due_date = '20-11-2026'; }],
    ['a due date with a time', r => { r.due_date = '2026-11-20T10:00:00Z'; }],
    ['a long scope', r => { r.scope = 'x'.repeat(2001); }],
    ['a location that is not a map', r => { r.location = 'Level 2'; }],
    ['a template that is not a map', r => { r.template = 'cl_1'; }],
    ['a conductor with no name', r => { r.conductor_id = ''; }],
    ['somebody else\'s organisation', r => { r.org_id = 'org2'; }],
    ['a year that is text', r => { r.inspection_year = '2026'; }],
    ['a creation time from the device', r => { r.created_at = new Ts(T0 - H); }],
    ['an update time from the device', r => { r.updated_at = new Ts(T0 - H); }],
    ['a last transition time from the device', r => { r.last_transition_at = new Ts(T0 + H); }],
    ['a stage time from the device', r => { r.stage_times = { scheduled: new Ts(T0 - DAY) }; }],
    ['a stage time for a stage it is not in', r => { r.stage_times = { scheduled: SERVER_TIME, closed: SERVER_TIME }; }],
    ['a creation time that is text', r => { r.created_at = '2026-11-14T07:00:00Z'; }],
  ];
  // a kind that does not exist, with everything else consistent (it would otherwise fall through to the last kind)
  refused(createInspection(newInspWorld(), PEOPLE.worker, { now: T0 }, { kind: 'quick', due_date: '2026-11-20', conductor_id: undefined }, 'in_progress', r => { r.kind = 'drill'; }, false).commit, 'a made-up kind');
  // an organisation administrator is not tied to a project, so only the shape of the project id protects it
  refused(createInspection(newInspWorld(), PEOPLE.orgAdmin, { now: T0 }, { project_id: '' }, 'scheduled', undefined, false).commit, 'no project, for an organisation administrator');
  refused(createInspection(newInspWorld(), PEOPLE.orgAdmin, { now: T0 }, { project_id: 'p'.repeat(129) }, 'scheduled', undefined, false).commit, 'a very long project id, for an organisation administrator');
  ok(createInspection(newInspWorld(), PEOPLE.orgAdmin, { now: T0 }, { project_id: 'other' }, 'scheduled', undefined, false).commit, 'control: an organisation administrator for any project');
  // a record of another year, with that year's counter opened properly
  refused(createInspection(newInspWorld(), PEOPLE.planner, { now: T0 }, {}, 'scheduled', (r, c) => { r.inspection_year = 2030; r.number = 'INS-2030-0001'; c.year = 2030; c.value = 1; c.__path = '/counters/ins_org1_2030'; }).commit, 'a record of the year 2030');
  // a record that does not move the counter at all, numbered with the counter's current value (a reused number)
  const reuse = newInspWorld();
  reuse.docs['/counters/ins_org1_2026'] = { org_id: 'org1', year: 2026, value: 4 };
  refused(createInspection(reuse, PEOPLE.planner, { now: T0 }, {}, 'scheduled', (r, c) => { c.__omit = true; r.number = 'INS-2026-0004'; }).commit, 'a record numbered with the current counter value and no counter move');
  refused(createInspection(newInspWorld(), PEOPLE.planner, { now: T0 }, {}, 'scheduled', (r, c) => { c.__omit = true; }).commit, 'a record with no counter at all');
  for (const [what, tweak] of attacks) {
    const w = newInspWorld();
    const r = createInspection(w, PEOPLE.planner, { now: T0 }, {}, 'scheduled', tweak, false);
    refused(r.commit, what);
  }
  // not allowed for this person, or this place
  refused(createInspection(newInspWorld(), PEOPLE.otherProj, { now: T0 }, {}, 'scheduled', undefined, false).commit, 'a project the person is not on');
  refused(createInspection(newInspWorld(), PEOPLE.viewer, { now: T0 }, {}, 'scheduled', undefined, false).commit, 'a client viewer');
  refused(createInspection(newInspWorld(), PEOPLE.worker, { now: T0 }, {}, 'scheduled', undefined, false).commit, 'a worker making an inspection');
  const w = newInspWorld();
  w.pointer('uid-nobody', { docId: 'nobody', org_id: 'org1', role: 'SUPERVISOR', project_ids: ['proj'] });
  assert.equal(w.commit('uid-signed-out-x', [{ kind: 'set', path: '/inspections/zz', data: {} }], T0).ok, false);
  // a quick check may have no due date; a bad one is still refused
  ok(createInspection(newInspWorld(), PEOPLE.worker, { now: T0 }, { kind: 'quick', due_date: undefined, conductor_id: undefined }, 'in_progress', undefined, false).commit, 'a quick check without a due date');
  refused(createInspection(newInspWorld(), PEOPLE.worker, { now: T0 }, { kind: 'quick', due_date: '20-11-2026', conductor_id: undefined }, 'in_progress', undefined, false).commit, 'a quick check with a bad due date');
});

// ─── forged writes: steps ──────────────────────────────────────────────────

test('forged writes: skipped stages and made-up transitions are refused', () => {
  const cases: Array<[string, string, string, Person]> = [
    ['submit a record that was never started', 'scheduled', 'submit', PEOPLE.conductor],
    ['close a record that was never started', 'scheduled', 'close', PEOPLE.approver],
    ['close a record that was never submitted', 'in_progress', 'close', PEOPLE.approver],
    ['complete an inspection (a step for quick checks)', 'in_progress', 'complete', PEOPLE.conductor],
    ['start it again after it was closed', 'closed', 'start', PEOPLE.conductor],
    ['submit it again after it was closed', 'closed', 'submit', PEOPLE.conductor],
    ['send a closed record back', 'closed', 'send_back', PEOPLE.approver],
    ['close it twice', 'closed', 'close', PEOPLE.approver],
    ['bring a cancelled record back', 'cancelled', 'reopen', PEOPLE.approver],
    ['start a cancelled record', 'cancelled', 'start', PEOPLE.conductor],
    ['add a note to a cancelled record', 'cancelled', 'add_note', PEOPLE.conductor],
    ['cancel it twice', 'cancelled', 'cancel', PEOPLE.approver],
    ['reopen a record that is not closed', 'submitted', 'reopen', PEOPLE.approver],
    ['send back a record that is still in progress', 'in_progress', 'send_back', PEOPLE.approver],
  ];
  for (const [what, stage, step, who] of cases) {
    const { w, id, clk } = recordAt(stage as any);
    const r = attemptStep(w, who, id, step as any, clk);
    refused(r.commit, what);
    assert.equal(r.engineOk, false, `${what}: the engine refuses it too`);
  }
  // a step that says one thing and does another
  const a = recordAt('in_progress');
  refused(attemptStep(a.w, PEOPLE.conductor, a.id, 'add_note', a.clk, { tweak: x => { x.status = 'closed'; x.stage_times.closed = new Ts(a.clk.now); } }).commit, 'a note that closes the record');
  const b = recordAt('scheduled');
  refused(attemptStep(b.w, PEOPLE.conductor, b.id, 'start', b.clk, { tweak: x => { x.status = 'submitted'; delete x.stage_times.in_progress; x.stage_times.submitted = new Ts(b.clk.now); } }).commit, 'a start that lands in submitted');
  const c = recordAt('in_progress');
  refused(attemptStep(c.w, PEOPLE.conductor, c.id, 'submit', c.clk, { tweak: x => { x.history[x.history.length - 1].action = 'close'; } }).commit, 'a submission labelled as a closing');
  const d = recordAt('in_progress');
  refused(d.w.commit(PEOPLE.conductor.uid, [{ kind: 'update', path: d.path, data: { ...d.w.docs[d.path], status: 'closed', updated_at: new Ts(d.clk.now) } }], d.clk.now), 'a status change with no history entry');
  const e = recordAt('in_progress');
  refused(e.w.commit(PEOPLE.conductor.uid, [{ kind: 'update', path: e.path, data: { ...e.w.docs[e.path], conductor_id: 'someone-else', updated_at: new Ts(e.clk.now) } }], e.clk.now), 'a change of conductor with no history entry');
});

test('forged writes: a step cannot land in a stage it does not lead to, even when the history and the times agree with the lie', () => {
  const lie = (x: any, to: string, now: number, dropPrev: boolean) => {
    const log = x.history[x.history.length - 1];
    const prev = log.stage;
    x.status = to;
    log.stage = to;
    const times = { ...x.stage_times };
    if (dropPrev && prev !== to) delete times[prev];
    times[to] = new Ts(now);
    x.stage_times = times;
  };
  const cases: Array<[string, string, string, Person, string, boolean]> = [
    ['a start that lands in closed', 'scheduled', 'start', PEOPLE.conductor, 'closed', true],
    ['a start that lands in cancelled', 'scheduled', 'start', PEOPLE.conductor, 'cancelled', true],
    ['a submission that lands in closed', 'in_progress', 'submit', PEOPLE.conductor, 'closed', true],
    ['a note that closes the record', 'in_progress', 'add_note', PEOPLE.planner, 'closed', false],
    ['a note that cancels the record', 'in_progress', 'add_note', PEOPLE.planner, 'cancelled', false],
    ['a send-back that lands in closed', 'submitted', 'send_back', PEOPLE.approver, 'closed', true],
    ['a closing that lands in in_progress', 'submitted', 'close', PEOPLE.approver, 'in_progress', true],
    ['a cancellation that lands in closed', 'in_progress', 'cancel', PEOPLE.approver, 'closed', true],
    ['a reopening that lands in submitted', 'closed', 'reopen', PEOPLE.approver, 'submitted', true],
    ['a change of conductor that closes the record', 'in_progress', 'reassign', PEOPLE.approver, 'closed', false],
  ];
  for (const [what, stage, step, who, to, drop] of cases) {
    const r = recordAt(stage as any);
    refused(attemptStep(r.w, who, r.id, step as any, r.clk, { fields: { conductor_id: 'new-one' }, tweak: x => lie(x, to, r.clk.now, drop) }).commit, what);
  }
});

test('forged writes: the history is append-only and says who really did it', () => {
  const control = recordAt('in_progress');
  ok(attemptStep(control.w, PEOPLE.planner, control.id, 'add_note', control.clk).commit, 'control: a plain note');
  const tweaks: Array<[string, (x: any) => void]> = [
    ['an earlier entry removed', x => { x.history = x.history.slice(1); }],
    ['an earlier entry edited', x => { x.history[0].note = 'edited later'; }],
    ['history replaced by its last entry', x => { x.history = [x.history[x.history.length - 1]]; }],
    ['two entries appended', x => { x.history = [...x.history, x.history[x.history.length - 1]]; }],
    ['entries reordered', x => { const h = x.history; x.history = [h[h.length - 1], ...h.slice(0, -1)]; }],
    ['another person named', x => { x.history[x.history.length - 1].user_id = 'someone-else'; }],
    ['another role claimed', x => { x.history[x.history.length - 1].role = 'ADMIN'; }],
    ['the wrong previous status', x => { x.history[x.history.length - 1].from = 'closed'; }],
    ['the wrong new status', x => { x.history[x.history.length - 1].stage = 'closed'; }],
    ['an extra key in the entry', x => { x.history[x.history.length - 1].evil = 1; }],
    ['a timestamp that is not text', x => { x.history[x.history.length - 1].timestamp = 5; }],
    ['an override flag from someone who is not an administrator', x => { const l = x.history[x.history.length - 1]; l.override = true; l.justification = 'because I said so, loudly'; }],
    ['the note removed from a step that needs one', x => { delete x.history[x.history.length - 1].note; }],
    ['a note that is too short', x => { x.history[x.history.length - 1].note = 'ab'; }],
    ['a note that is too long', x => { x.history[x.history.length - 1].note = 'x'.repeat(1001); }],
    ['the history removed altogether', x => { x.history = []; }],
    ['the history replaced by something that is not a list', x => { x.history = { a: 1 }; }],
  ];
  for (const [what, tweak] of tweaks) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.planner, r.id, 'add_note', r.clk, { tweak }).commit, what);
  }
  // an administrator who is not the conductor may submit, but only with a written justification, and it says so
  const just = 'the conductor is on leave and the client is waiting';
  for (const admin of [PEOPLE.admin, PEOPLE.orgAdmin]) {
    const o = recordAt('in_progress');
    const r = attemptStep(o.w, admin, o.id, 'submit', o.clk, { justification: just });
    assert.equal(r.engineOk, true);
    ok(r.commit, `control: ${admin.role} overriding with a justification`);
    assert.equal(o.w.docs[o.path].history[o.w.docs[o.path].history.length - 1].override, true);
  }
  const overrides: Array<[string, (x: any) => void]> = [
    ['an override with no justification', x => { delete x.history[x.history.length - 1].justification; }],
    ['an override with a justification that is too short', x => { x.history[x.history.length - 1].justification = 'short'; }],
    ['an override whose flag was removed', x => { delete x.history[x.history.length - 1].override; }],
    ['an override flagged false', x => { x.history[x.history.length - 1].override = false; }],
  ];
  for (const [what, tweak] of overrides) {
    const o = recordAt('in_progress');
    refused(attemptStep(o.w, PEOPLE.admin, o.id, 'submit', o.clk, { justification: just, tweak }).commit, what);
  }
});

test('forged writes: times come from the server, not from the device', () => {
  const bad = (x: any, key: string, value: any) => { x[key] = value; };
  const submit: Array<[string, (x: any, now: number) => void]> = [
    ['an old last-transition time', (x, now) => bad(x, 'last_transition_at', new Ts(now - H))],
    ['a future last-transition time', (x, now) => bad(x, 'last_transition_at', new Ts(now + H))],
    ['a last-transition time that is text', x => bad(x, 'last_transition_at', '2026-11-14T07:00:00Z')],
    ['a wrong update time', (x, now) => bad(x, 'updated_at', new Ts(now - MIN))],
    ['an update time removed', x => { delete x.updated_at; }],
    ['a stage time from the device', (x, now) => { x.stage_times.submitted = new Ts(now - H); }],
    ['a signature time from the device', (x, now) => { x.submission.at = new Ts(now - DAY); }],
    ['a signature time that is text', x => { x.submission.at = '2026-11-14'; }],
  ];
  for (const [what, tweak] of submit) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.conductor, r.id, 'submit', r.clk, { tweak: x => tweak(x, r.clk.now) }).commit, what);
  }
  const closure = recordAt('submitted');
  refused(attemptStep(closure.w, PEOPLE.approver, closure.id, 'close', closure.clk, { tweak: x => { x.closure.at = new Ts(closure.clk.now - DAY); } }).commit, 'a closing time from the device');
  // a step that leaves the stage alone leaves every stage time alone
  for (const [what, tweak] of [
    ['an earlier stage time rewritten', (x: any, now: number) => { x.stage_times.in_progress = new Ts(now); }],
    ['a stage time added for a stage it never reached', (x: any, now: number) => { x.stage_times.closed = new Ts(now); }],
    ['all the stage times removed', (x: any) => { x.stage_times = {}; }],
  ] as Array<[string, (x: any, now: number) => void]>) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.planner, r.id, 'add_note', r.clk, { tweak: x => tweak(x, r.clk.now) }).commit, what);
  }
  // and a stage that changes writes only its own time
  const t = recordAt('in_progress');
  refused(attemptStep(t.w, PEOPLE.conductor, t.id, 'submit', t.clk, { tweak: x => { x.stage_times.in_progress = new Ts(t.clk.now); } }).commit, 'an earlier stage time rewritten along with a step');
});

test('forged writes: nobody signs for somebody else', () => {
  const s = recordAt('in_progress');
  refused(attemptStep(s.w, PEOPLE.conductor, s.id, 'submit', s.clk, { tweak: x => { x.submission.by = 'app'; } }).commit, 'a submission signed by someone else');
  const s2 = recordAt('in_progress');
  refused(attemptStep(s2.w, PEOPLE.conductor, s2.id, 'submit', s2.clk, { tweak: x => { delete x.submission.by; } }).commit, 'a submission with no signer');
  const c = recordAt('submitted');
  refused(attemptStep(c.w, PEOPLE.approver, c.id, 'close', c.clk, { tweak: x => { x.closure.by = 'conductor'; } }).commit, 'a closing signed by someone else');
  const c2 = recordAt('submitted');
  refused(attemptStep(c2.w, PEOPLE.approver, c2.id, 'close', c2.clk, { tweak: x => { x.closure.evil = 1; } }).commit, 'a closing record with an extra key');
  const c3 = recordAt('submitted');
  refused(attemptStep(c3.w, PEOPLE.approver, c3.id, 'close', c3.clk, { note: 'looks right', tweak: x => { x.closure.note = 'a different note'; } }).commit, 'a closing note that is not the history note');
  const m = recordAt('in_progress');
  refused(attemptStep(m.w, PEOPLE.conductor, m.id, 'submit', m.clk, { tweak: x => { x.closure = { by: 'conductor', at: SERVER_TIME }; } }).commit, 'a closing record smuggled into a submission');
  // a signed record stamped when the step does not stamp one
  const n = recordAt('in_progress');
  refused(attemptStep(n.w, PEOPLE.planner, n.id, 'add_note', n.clk, { tweak: x => { x.closure = { by: 'planner', at: new Ts(n.clk.now) }; } }).commit, 'a note that also closes');
  // the conductor cannot review their own work, even with a justification, unless they are an administrator
  const own = recordAt('submitted');
  refused(attemptStep(own.w, PEOPLE.conductor, own.id, 'close', own.clk, { justification: 'it is only a small inspection really' }).commit, 'the conductor closing their own inspection');
  refused(attemptStep(own.w, PEOPLE.conductor, own.id, 'send_back', own.clk, { justification: 'it is only a small inspection really' }).commit, 'the conductor sending back their own inspection');
});

test('forged writes: a person of another organisation or project cannot step or save, whatever their role and id', () => {
  // the same id as the real conductor, in another organisation and in another project
  const evil: Person[] = [
    { uid: 'uid-evil-org', id: 'conductor', name: 'Someone', role: 'SUPERVISOR', org: 'org2', projects: ['proj'] } as Person,
    { uid: 'uid-evil-proj', id: 'conductor', name: 'Someone', role: 'SUPERVISOR', org: 'org1', projects: ['other'] } as Person,
    { uid: 'uid-evil-mgr', id: 'app', name: 'Someone', role: 'HSE_MANAGER', org: 'org2', projects: ['proj'] } as Person,
    { uid: 'uid-evil-mgr2', id: 'app', name: 'Someone', role: 'HSE_MANAGER', org: 'org1', projects: ['other'] } as Person,
  ];
  for (const who of evil) {
    for (const [stage, step] of [['submitted', 'close'], ['submitted', 'send_back'], ['in_progress', 'add_note'], ['in_progress', 'cancel'], ['in_progress', 'submit'], ['scheduled', 'start'], ['closed', 'reopen']] as const) {
      const r = recordAt(stage);
      r.w.pointer(who.uid, { docId: who.id, org_id: who.org, role: who.role, project_ids: who.projects });
      refused(attemptStep(r.w, who, r.id, step, r.clk).commit, `${who.uid} doing ${step} on a ${stage} record`);
    }
    const r = recordAt('in_progress');
    r.w.pointer(who.uid, { docId: who.id, org_id: who.org, role: who.role, project_ids: who.projects });
    const d: any = { ...r.w.docs[r.path], answers: answersOf('fail'), updated_at: new Ts(r.clk.now) };
    refused(r.w.commit(who.uid, [{ kind: 'update', path: r.path, data: d }], r.clk.now), `${who.uid} saving answers`);
  }
  // a record that looks modern but has no number is an old record: nobody changes it
  const old = recordAt('in_progress');
  const d0: any = { ...old.w.docs[old.path] };
  delete d0.number;
  old.w.docs[old.path] = d0;
  refused(old.w.commit(PEOPLE.conductor.uid, [{ kind: 'update', path: old.path, data: { ...d0, answers: answersOf('fail'), updated_at: new Ts(old.clk.now) } }], old.clk.now), 'saving answers on a record with no number');
  refused(attemptStep(old.w, PEOPLE.planner, old.id, 'add_note', old.clk).commit, 'a note on a record with no number');
});

test('forged writes: the fields a step may touch, and nothing else', () => {
  const extras: Array<[string, (x: any) => void]> = [
    ['the answers changed by a submission', x => { x.answers = { i1: { value: 'fail' }, i2: { value: 'pass' }, i3: { value: 'pass' } }; }],
    ['the checklist changed by a submission', x => { x.items = [...x.items, { id: 'i4', text: 'one more' }]; }],
    ['the title changed by a submission', x => { x.title = 'Something else'; }],
    ['the number changed by a submission', x => { x.number = 'INS-2026-0999'; }],
    ['the organisation changed by a submission', x => { x.org_id = 'org2'; }],
    ['the project changed by a submission', x => { x.project_id = 'other'; }],
    ['the creator changed by a submission', x => { x.creator_id = 'someone-else'; }],
    ['the kind changed by a submission', x => { x.kind = 'audit'; }],
    ['the conductor changed by a submission', x => { x.conductor_id = 'someone-else'; }],
    ['a field that does not exist', x => { x.evil = true; }],
    ['findings added by a submission', x => { x.findings = [{ id: 'f9' }]; }],
  ];
  for (const [what, tweak] of extras) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.conductor, r.id, 'submit', r.clk, { tweak }).commit, what);
  }
  for (const [what, tweak] of [
    ['a note that also changes the conductor', (x: any) => { x.conductor_id = 'someone-else'; }],
    ['a note that also changes the answers', (x: any) => { x.answers = {}; }],
    ['a note that also changes the checklist', (x: any) => { x.items = []; }],
    ['a note that also rewrites the title', (x: any) => { x.title = 'Something else'; }],
    ['a note that moves the record to another project', (x: any) => { x.project_id = 'other'; }],
    ['a note that moves the record to another organisation', (x: any) => { x.org_id = 'org2'; }],
  ] as Array<[string, (x: any) => void]>) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.planner, r.id, 'add_note', r.clk, { tweak }).commit, what);
  }
  // changing the conductor changes only the conductor, to a real value, and a different one
  const ok1 = recordAt('in_progress');
  ok(attemptStep(ok1.w, PEOPLE.approver, ok1.id, 'reassign', ok1.clk, { fields: { conductor_id: 'new-one' } }).commit, 'control: a new conductor');
  assert.equal(ok1.w.docs[ok1.path].conductor_id, 'new-one');
  for (const [what, id] of [['the same conductor again', 'conductor'], ['an empty conductor', ''], ['a very long conductor id', 'x'.repeat(129)]] as Array<[string, string]>) {
    const r = recordAt('in_progress');
    refused(attemptStep(r.w, PEOPLE.approver, r.id, 'reassign', r.clk, { fields: { conductor_id: id } }).commit, what);
  }
  const r2 = recordAt('in_progress');
  refused(attemptStep(r2.w, PEOPLE.approver, r2.id, 'reassign', r2.clk, { fields: { conductor_id: 'new-one' }, tweak: x => { x.title = 'sneaky'; } }).commit, 'a change of conductor that also rewrites the title');
  // the new conductor then holds the pen, and the old one does not
  const r3 = recordAt('in_progress');
  ok(attemptStep(r3.w, PEOPLE.approver, r3.id, 'reassign', r3.clk, { fields: { conductor_id: 'rev' } }).commit, 'hand over to the reviewer');
  ok(saveInspection(r3.w, PEOPLE.reviewer, r3.id, { answers: answersOf('fail') }, later(r3.clk)).commit, 'the new conductor records');
  assert.equal(saveInspection(r3.w, PEOPLE.conductor, r3.id, { answers: answersOf('pass') }, later(r3.clk)).commit, null, 'the old one no longer can');
});

// ─── forged writes: saving ─────────────────────────────────────────────────

test('saving answers and findings: only the conductor, only while in progress, and nothing else changes', () => {
  const base = () => recordAt('in_progress');
  const direct = (r: ReturnType<typeof base>, who: Person, edit: (d: any) => void, now = r.clk.now + MIN) => {
    const d: any = { ...r.w.docs[r.path], answers: { i1: { value: 'fail' }, i2: { value: 'pass' }, i3: { value: 'pass' } }, updated_at: new Ts(now) };
    edit(d);
    return r.w.commit(who.uid, [{ kind: 'update', path: r.path, data: d }], now);
  };
  const c0 = base();
  ok(direct(c0, PEOPLE.conductor, () => {}), 'control: the conductor saves');
  track(c0.w);
  for (const [what, who] of [['another reviewer', PEOPLE.reviewer], ['the approver', PEOPLE.approver], ['an administrator', PEOPLE.admin], ['the planner', PEOPLE.planner], ['a worker', PEOPLE.worker], ['a client viewer', PEOPLE.viewer], ['somebody in another organisation', PEOPLE.outsider]] as Array<[string, Person]>) {
    refused(direct(base(), who, () => {}), `${what} saving someone else's answers`);
  }
  // the conductor's own role must be allowed to conduct that kind: a worker cannot conduct an inspection, however it came about
  const wk = base();
  wk.w.docs[wk.path] = { ...wk.w.docs[wk.path], conductor_id: 'w' };
  refused(direct(wk, PEOPLE.worker, () => {}), 'a worker who is named conductor of an inspection');
  const q = recordAt('in_progress', 'quick');
  ok(direct(q, PEOPLE.conductor, () => {}), 'the conductor of a quick check');
  // only in progress
  for (const stage of ['scheduled', 'submitted', 'closed', 'cancelled']) {
    const r = base();
    r.w.docs[r.path] = docAt('inspection', stage);
    refused(direct(r, PEOPLE.conductor, () => {}), `saving while ${stage}`);
  }
  // nothing but answers, findings and the update time may change
  const forbidden: Array<[string, (d: any) => void]> = [
    ['the status', d => { d.status = 'closed'; }],
    ['the history', d => { d.history = []; }],
    ['the conductor', d => { d.conductor_id = 'someone-else'; }],
    ['the number', d => { d.number = 'INS-2026-0999'; }],
    ['the kind', d => { d.kind = 'audit'; }],
    ['the checklist', d => { d.items = []; }],
    ['the title', d => { d.title = 'Something else'; }],
    ['the project', d => { d.project_id = 'other'; }],
    ['the organisation', d => { d.org_id = 'org2'; }],
    ['the creator', d => { d.creator_id = 'someone-else'; }],
    ['the due date', d => { d.due_date = '2027-01-01'; }],
    ['a submission', d => { d.submission = { by: 'conductor', at: SERVER_TIME }; }],
    ['a closure', d => { d.closure = { by: 'conductor', at: new Ts(T0) }; }],
    ['the score', d => { d.score = { ...SCORE_PASS }; }],
    ['the stage times', d => { d.stage_times = {}; }],
    ['the last-transition time', d => { d.last_transition_at = new Ts(T0 + DAY); }],
    ['the creation time', d => { d.created_at = new Ts(T0 + DAY); }],
    ['a new field', d => { d.evil = true; }],
  ];
  for (const [what, edit] of forbidden) refused(direct(base(), PEOPLE.conductor, edit), `saving that also changes ${what}`);
  // the update time is the server's
  const t = base();
  refused(direct(t, PEOPLE.conductor, d => { d.updated_at = new Ts(t.clk.now - H); }), 'an update time from the device');
  const t2 = base();
  refused(direct(t2, PEOPLE.conductor, d => { delete d.updated_at; }), 'no update time');
  // bounds
  const m = base();
  refused(direct(m, PEOPLE.conductor, d => { d.answers = { a: { value: 'pass' }, b: { value: 'pass' }, c: { value: 'pass' }, d: { value: 'pass' } }; }), 'more answers than there are items');
  const f = base();
  refused(direct(f, PEOPLE.conductor, d => { d.findings = Array.from({ length: 101 }, (_, i) => ({ id: `f${i}` })); }), 'more than 100 findings');
  const g = base();
  refused(direct(g, PEOPLE.conductor, d => { d.findings = 'none'; }), 'findings that are not a list');
  const h = base();
  refused(direct(h, PEOPLE.conductor, d => { d.answers = 'none'; }), 'answers that are not a map');
  // a save that changes nothing it may change is not a save
  const n = base();
  refused(n.w.commit(PEOPLE.conductor.uid, [{ kind: 'update', path: n.path, data: { ...n.w.docs[n.path], updated_at: new Ts(n.clk.now) } }], n.clk.now), 'a save that changes only the update time');
  // through the engine's own plan: the app's save is accepted, and answers are written one path each
  const s = base();
  const r = saveInspection(s.w, PEOPLE.conductor, s.id, { answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [{ id: 'f1', item_id: 'i2', description: 'Guardrail missing', risk: 'High', owner_id: 'o', due_date: '2026-11-30' }] }, s.clk);
  assert.ok(r.commit);
  ok(r.commit, 'the app\'s own save');
  assert.equal(s.w.docs[s.path].history.length, 2, 'saving adds no history entry');
});

// ─── deletes, old records, reading ─────────────────────────────────────────

test('deletes: a numbered record is never deleted; an old record only by an administrator', () => {
  for (const stage of STAGES) {
    const r = recordAt(stage as any);
    for (const p of Object.values(PEOPLE)) refused(r.w.commit(p.uid, [{ kind: 'delete', path: r.path }], r.clk.now), `${p.role} deleting a ${stage} record`);
    assert.ok(r.w.docs[r.path], `the ${stage} record is still there`);
  }
  const legacy = { org_id: 'org1', project_id: 'proj', status: 'Ongoing', title: 'An old inspection', items: [], audit_trail: [] };
  for (const p of Object.values(PEOPLE)) {
    const w = newInspWorld();
    w.docs['/inspections/old'] = legacy;
    const r = w.commit(p.uid, [{ kind: 'delete', path: '/inspections/old' }], T0);
    assert.equal(r.ok, OVERRIDERS_LIST.includes(p.role) && p.org === 'org1', `${p.role} deleting an old record`);
  }
  const oa2 = { uid: 'uid-oa-org2', id: 'oa2', name: 'Someone', role: 'ORG_ADMIN', org: 'org2', projects: ['proj'] } as Person;
  const wo = newInspWorld();
  wo.pointer(oa2.uid, { docId: oa2.id, org_id: oa2.org, role: oa2.role, project_ids: oa2.projects });
  wo.docs['/inspections/old'] = legacy;
  refused(wo.commit(oa2.uid, [{ kind: 'delete', path: '/inspections/old' }], T0), 'an organisation administrator of another organisation deleting an old record');
  // an old record cannot be changed by anyone: not by a step, not by a save
  for (const p of Object.values(PEOPLE)) {
    const w = newInspWorld();
    w.docs['/inspections/old'] = legacy;
    refused(w.commit(p.uid, [{ kind: 'update', path: '/inspections/old', data: { ...legacy, title: 'changed' } }], T0), `${p.role} changing an old record`);
    refused(w.commit(p.uid, [{ kind: 'update', path: '/inspections/old', data: { ...legacy, status: 'in_progress', history: [{ action: 'start' }], updated_at: new Ts(T0), last_transition_at: new Ts(T0) } }], T0), `${p.role} stepping an old record`);
  }
  // and it can still be read by the people it was for
  const w = newInspWorld();
  w.docs['/inspections/old'] = legacy;
  assert.equal(w.canRead(PEOPLE.worker.uid, '/inspections/old', T0), true);
  assert.equal(w.canRead(PEOPLE.outsider.uid, '/inspections/old', T0), false);
});

test('reading: the people of the organisation and the project, as for every other collection', () => {
  const w = newInspWorld();
  w.docs['/inspections/a'] = docAt('inspection', 'in_progress');
  for (const p of [PEOPLE.planner, PEOPLE.conductor, PEOPLE.reviewer, PEOPLE.approver, PEOPLE.admin, PEOPLE.orgAdmin, PEOPLE.worker, PEOPLE.viewer]) {
    assert.equal(w.canRead(p.uid, '/inspections/a', T0), true, `${p.role} of the project`);
  }
  assert.equal(w.canRead(PEOPLE.outsider.uid, '/inspections/a', T0), false, 'another organisation');
  assert.equal(w.canRead(PEOPLE.otherProj.uid, '/inspections/a', T0), false, 'a person of another project');
  assert.equal(w.canRead(null as any, '/inspections/a', T0), false, 'signed out');
  assert.equal(w.canRead('uid-nobody', '/inspections/a', T0), false, 'no pointer');
  const wide = worldWith([mk('oa2', 'ORG_ADMIN', 'org1', ['other'])]);
  wide.docs['/inspections/a'] = docAt('inspection', 'in_progress');
  assert.equal(wide.canRead('uid-oa2', '/inspections/a', T0), true, 'an organisation administrator is not tied to a project');
});

// ─── the gates the database can check, and the ones it cannot ──────────────

test('gates in the rules: what the database checks of a submission', () => {
  const stage = (kind: string, ready = true, over: Record<string, any> = {}) => { const w = worldAllRoles(); w.docs['/inspections/a'] = { ...docAt(kind, 'in_progress', ready), ...over }; return w; };
  const step = (w: any, who: Person, name: any) => attemptStep(w, who, 'a', name, { now: T0 + H }, {});
  const cond = person('SUPERVISOR', 'conductor');
  // answered: a submission needs as many answers as there are items
  const blank = step(stage('inspection', false), cond, 'submit');
  assert.equal(blank.engineOk, false);
  refused(blank.commit, 'a submission with nothing answered');
  const half = step(stage('inspection', true, { answers: { i1: { value: 'pass' }, i2: { value: 'pass' } } }), cond, 'submit');
  refused(half.commit, 'a submission with 2 of 3 answered');
  ok(step(stage('inspection'), cond, 'submit').commit, 'control: everything answered');
  // a forged score that claims everything is answered does not get past the count of answers
  const claimed = worldAllRoles();
  claimed.docs['/inspections/a'] = { ...docAt('inspection', 'in_progress'), answers: { i1: { value: 'pass' } } };
  refused(attemptStep(claimed, cond, 'a', 'submit', { now: T0 + H }, { tweak: x => { x.score = { ...SCORE_PASS }; } }).commit, 'a submission with one answer and a score that says three');
  // an administrator may start a record for someone else, but not one that has no conductor
  const lone = worldAllRoles();
  lone.docs['/inspections/a'] = { ...docAt('inspection', 'scheduled'), conductor_id: '' };
  const startNone = attemptStep(lone, person('ADMIN', 'other'), 'a', 'start', { now: T0 + H }, { justification: 'nobody was ever named, so I am starting it' });
  assert.equal(startNone.engineOk, false);
  refused(startNone.commit, 'starting a record that has no conductor, as an administrator');
  // template and conductor: a record cannot be started with no checklist or no conductor
  for (const [what, over] of [['no checklist', { items: [] }], ['no conductor', { conductor_id: '' }]] as Array<[string, any]>) {
    const w = worldAllRoles();
    w.docs['/inspections/a'] = { ...docAt('inspection', 'scheduled'), ...over };
    const r = attemptStep(w, over.conductor_id === '' ? person('SUPERVISOR', 'other') : cond, 'a', 'start', { now: T0 + H }, {});
    refused(r.commit, `starting with ${what}`);
  }
  // raise_actions: a quick check with findings is completed only by someone who can raise its actions
  const fnd = { id: 'f1', item_id: 'i2', description: 'Guardrail missing on level 2', risk: 'High', owner_id: 'o', due_date: '2026-11-30' };
  const quickWith = (role: string) => {
    const w = worldAllRoles();
    w.docs['/inspections/a'] = { ...docAt('quick', 'in_progress'), answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [fnd] };
    return attemptStep(w, person(role, 'conductor'), 'a', 'complete', { now: T0 + H }, {});
  };
  for (const role of ROLES) {
    const r = quickWith(role);
    assert.equal(r.commit.ok, r.engineOk, `a quick check with a finding completed by ${role}: the rules and the engine agree`);
    assert.equal(r.commit.ok, REVIEWERS_LIST.includes(role), `${role}`);
  }
  // the number of findings cannot change in a submission
  for (const [what, tweak] of [['a finding removed', (x: any) => { x.findings = []; }], ['a finding added', (x: any) => { x.findings = [...x.findings, { id: 'f2' }]; }]] as Array<[string, (x: any) => void]>) {
    const w = worldAllRoles();
    w.docs['/inspections/a'] = { ...docAt('inspection', 'in_progress'), answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [fnd] };
    refused(attemptStep(w, cond, 'a', 'submit', { now: T0 + H }, { tweak }).commit, `a submission with ${what}`);
  }
});

test('gates in the rules: a forged score is refused', () => {
  const forged = (what: string, tweak: (score: any) => void, answers: any = answersOf('pass')) => {
    const w = worldAllRoles();
    w.docs['/inspections/a'] = { ...docAt('inspection', 'in_progress'), answers };
    refused(attemptStep(w, person('SUPERVISOR', 'conductor'), 'a', 'submit', { now: T0 + H }, { tweak: x => tweak(x.score) }).commit, what);
  };
  forged('a score with one item unanswered', s => { s.unanswered = 1; s.scored = 2; s.passed = 2; });
  forged('a score of more than 100', s => { s.percent = 150; });
  forged('a negative score', s => { s.percent = -1; });
  forged('a score with an extra key', s => { s.evil = 1; });
  forged('a score with a key missing', s => { delete s.earned; });
  forged('a score for a different number of items', s => { s.items = 4; });
  forged('a score whose parts do not add up', s => { s.passed = 2; });
  forged('a score whose earned points are wrong', s => { s.earned = 2; });
  forged('a score that is not a map', s => { s.nope = 1; delete s.items; });
  forged('a percentage with nothing scored', s => { s.percent = 100; }, answersOf('na'));
  forged('a score of text', s => { s.passed = '3'; });
  // forgeries that change one thing at a time, so that only one check can refuse each
  forged('only the unanswered count raised', s => { s.unanswered = 1; });
  forged('items and not-applicable raised together', s => { s.items = 4; s.na = 1; });
  forged('only not-applicable raised', s => { s.na = 1; });
  forged('the parts moved off the scored count', s => { s.passed = 2; s.earned = 2; });
  forged('negative counts that still add up', s => { s.passed = 4; s.failed = -1; s.earned = 4; s.percent = 100; });
  forged('fractional counts that still add up', s => { s.passed = 2.5; s.partial = 0.5; s.earned = 2.75; s.percent = 91.7; });
  const w = worldAllRoles();
  w.docs['/inspections/a'] = { ...docAt('inspection', 'in_progress'), answers: answersOf('na') };
  ok(attemptStep(w, person('SUPERVISOR', 'conductor'), 'a', 'submit', { now: T0 + H }, {}).commit, 'control: all not applicable, no percentage');
  assert.equal(w.docs['/inspections/a'].score.percent, null);
});

test('NOT ENFORCED by the database (the engine and the service check these; a rule cannot loop over a checklist)', () => {
  const cond = person('SUPERVISOR', 'conductor');
  const run = (over: Record<string, any>, tweak?: (x: any) => void) => {
    const w = worldAllRoles();
    w.docs['/inspections/a'] = { ...docAt('inspection', 'in_progress'), ...over };
    return attemptStep(w, cond, 'a', 'submit', { now: T0 + H }, { tweak });
  };
  // a failed item with no finding: the engine refuses, the database does not
  const a = run({ answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } } });
  assert.equal(a.engineOk, false);
  assert.equal(a.commit.ok, true, 'the database lets a failed item go without a finding');
  // a finding that is not complete: no owner, no due date
  const b = run({ answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [{ id: 'f1', item_id: 'i2', description: 'x', risk: '', owner_id: '', due_date: '' }] });
  assert.equal(b.engineOk, false);
  assert.equal(b.commit.ok, true, 'the database lets an incomplete finding through');
  // answers to items that do not exist, enough of them to match the count, with a score to match
  const c = run({ answers: { a: { value: 'pass' }, b: { value: 'pass' }, c: { value: 'pass' } } }, x => { x.score = { ...SCORE_PASS }; });
  assert.equal(c.engineOk, false);
  assert.equal(c.commit.ok, true, 'the database counts the answers, it does not know which items they belong to');
  // a finding that claims an action which does not exist
  const d = run({ answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [{ id: 'f1', item_id: 'i2', description: 'Guardrail missing', risk: 'High', owner_id: 'o', due_date: '2026-11-30', action_id: 'made-up', action_ref: 'ACT-2026-9999' }] });
  assert.equal(d.commit.ok, true, 'the database cannot tell that the action is not real');
  // so the lists in the generator say exactly this, and a gate in neither list stops the generator
  assert.deepEqual([...ENFORCED_GATES].sort(), ['answered', 'conductor', 'needs_review', 'raise_actions', 'template']);
  assert.deepEqual([...NOT_ENFORCED_GATES].sort(), ['findings', 'findings_complete']);
});

// ─── the three counters ────────────────────────────────────────────────────

test('counters of the three kinds: who may open one, and that it only counts up by one', () => {
  for (const [key, roles] of [['ins', REVIEWERS_LIST], ['aud', REVIEWERS_LIST], ['chk', STAFF_LIST]] as Array<[string, string[]]>) {
    for (const role of ROLES) {
      const p = mk(`id-${role}`, role);
      const w = worldWith([p]);
      const r = w.commit(p.uid, [{ kind: 'set', path: `/counters/${key}_org1_2026`, data: { org_id: 'org1', year: 2026, value: 1 } }], T0);
      assert.equal(r.ok, roles.includes(role), `${key} opened by ${role}`);
    }
  }
  const w = newInspWorld();
  const p = PEOPLE.planner;
  const at = (value: number, key = 'ins', org = 'org1', year = 2026) => w.commit(p.uid, [{ kind: w.docs[`/counters/${key}_${org}_${year}`] ? 'update' : 'set', path: `/counters/${key}_${org}_${year}`, data: { org_id: org, year, value } }], T0);
  ok(at(1), 'open at 1');
  ok(at(2), 'count to 2');
  refused(at(4), 'count to 4 from 2');
  refused(at(2), 'count to 2 again');
  refused(at(1), 'count backwards');
  ok(at(3), 'count to 3');
  refused(at(1, 'ins', 'org2'), 'a counter of another organisation');
  refused(at(1, 'xyz'), 'a counter of a kind that does not exist');
  // opening a counter at 5 would let a record start at INS-2026-0005
  const w2 = newInspWorld();
  refused(w2.commit(p.uid, [{ kind: 'set', path: '/counters/ins_org1_2026', data: { org_id: 'org1', year: 2026, value: 5 } }], T0), 'a counter opened at 5');
});

// ─── the generated text ────────────────────────────────────────────────────

test('the generated text: markers, the header says what is enforced, every function is prefixed, every gate is classified', () => {
  const text: string = inspRules.text;
  assert.ok(text.startsWith(START_MARK));
  assert.ok(text.endsWith(END_MARK));
  assert.match(text, /ENFORCED HERE/);
  assert.match(text, /NOT ENFORCED/);
  for (const g of NOT_ENFORCED_GATES) assert.ok(text.includes(g), `the header names ${g}`);
  for (const g of ENFORCED_GATES) assert.ok(text.includes(g), `the header names ${g}`);
  const names = [...inspRules.block.functions.matchAll(/function (\w+)\(/g)].map(m => m[1]);
  assert.ok(names.length >= 10);
  for (const n of names) assert.ok(n.startsWith('ins'), `${n} carries the module prefix`);
  for (const id of Object.keys(M.STEPS)) assert.ok(text.includes(`a == '${id}'`), `the step ${id} has a clause`);
  const all = Object.keys(M.GATES).sort();
  assert.deepEqual([...ENFORCED_GATES, ...NOT_ENFORCED_GATES].sort(), all, 'every gate is classified, none twice');
  // it is built from the model alone and the same every time
  assert.equal(buildInspectionsRules(M).text, text);
  // a gate nobody classified stops the generator
  assert.throws(() => buildInspectionsRules({ ...M, GATES: { ...M.GATES, brand_new_gate: 'x' } }), /neither enforced nor listed/);
  // one match block, for one collection
  assert.deepEqual(inspRules.block.matches.map((m: any) => m.path), ['/inspections/{docId}']);
  assert.deepEqual(inspRules.block.matches[0].allows.map((a: any) => a.ops.join()), ['read', 'create', 'update', 'delete']);
});

test('firestore.rules follows the go-live switch: the generated block and no interim lock when it is on, the reverse when it is off', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(rules.includes('>>> INSPECTIONS'), M.GO_LIVE);
  assert.equal((rules.match(/match \/inspections\/\{docId\}/g) ?? []).length, 1, 'exactly one match block for inspections');
  assert.equal(rules.includes('match /inspections/{docId} {\n      allow read: if isAccessible(resource.data);'), !M.GO_LIVE, 'the interim lock is there exactly while go-live is off');
});

test('the cost of a request stays inside what Firestore allows', () => {
  assert.ok(maxAccess <= 20, `at most 20 document reads per batch (saw ${maxAccess})`);
  assert.ok(maxEvalsSingle <= 1000, `at most 1000 expression evaluations for a commit that writes one record (saw ${maxEvalsSingle})`);
  for (const fn of ['insUpdateOk', 'insCreateOk', 'actCreateOk']) {
    assert.ok((maxOp[fn] ?? 0) > 0, `${fn} was measured`);
    assert.ok(maxOp[fn] <= 1000, `${fn} costs at most 1000 evaluations on its own (saw ${maxOp[fn]})`);
  }
  assert.ok(maxEvalsSingle > 0, 'the cost was measured');
});

test("a worker's quick check with findings: handed to a reviewer, who closes it with its actions; the worker cannot", () => {
  const w = newInspWorld();
  const clk = { now: T0 };
  const { worker, reviewer } = PEOPLE;
  const made = createInspection(w, worker, clk, { kind: 'quick', conductor_id: worker.id, due_date: undefined }, 'in_progress');
  ok(made.commit, 'the worker starts a quick check');
  const id = made.id;
  const found = { id: 'f1', item_id: 'i2', description: 'Guardrail missing', risk: 'High', owner_id: reviewer.id, due_date: '2026-11-30' };
  ok(saveInspection(w, worker, id, { answers: { ...answersOf('pass'), i2: { value: 'fail' } }, findings: [found] }, later(clk)).commit, 'the finding is saved');
  refused(attemptStep(w, worker, id, 'complete', later(clk)).commit, 'the worker completes it, forged');
  refused(attemptStep(w, worker, id, 'hand_over', later(clk), { tweak: x => { x.score.passed = 99; } }).commit, 'a made-up score');
  const handed = stepInspection(w, worker, id, 'hand_over', later(clk));
  ok(handed.commit, 'hand over');
  assert.equal(w.docs[`/inspections/${id}`].status, 'submitted');
  refused(attemptStep(w, worker, id, 'review_close', later(clk)).commit, 'the worker closes their own, forged');
  refused(attemptStep(w, reviewer, id, 'review_close', later(clk), { tweak: x => { x.findings = []; } }).commit, 'a reviewer drops the finding while closing');
  const closed = stepInspection(w, reviewer, id, 'review_close', later(clk), { links: { f1: { action_id: 'a1', action_ref: 'ACT-2026-0001' } } });
  ok(closed.commit, 'a reviewer closes it');
  assert.equal(closed.engine.ok && closed.engine.actions.length, 1);
  const rec = w.docs[`/inspections/${id}`];
  assert.equal(rec.status, 'closed');
  assert.equal(rec.findings[0].action_ref, 'ACT-2026-0001');
  track(w);
});
