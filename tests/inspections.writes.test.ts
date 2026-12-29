// The step decisions and the write plans of inspections, audits and quick checks: what each step writes, a whole life of
// a record applied step by step, saving answers, findings becoming actions, and who is told. The rules of the house are
// stated again here in plain lists (not read from the model), so a change to the model has to be a deliberate one.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as M from '../src/lib/inspections/model';
import {
  LEGACY_MESSAGE, canCreate, prepareTransition, validateNewInspection, validateSave, type StepId,
} from '../src/lib/inspections/engine';
import { buildNewInspection, planFindingActions, planSaveWrite, planTransitionWrite } from '../src/lib/inspections/writes';
import { planNotifications, type NotifyUser } from '../src/lib/inspections/notify';
import { SERVER_TIME, applyUpdate, isSentinel } from '../src/lib/shared/writes';
import { NOTIFICATION_TYPES } from '../src/lib/shared/notifications';
import { CREATE_ROLES as ACTION_CREATE_ROLES, KINDS as ACTION_KINDS, PRIORITIES, SOURCE_TYPES } from '../src/lib/actions/model';

// ─── the rules of the house, in plain lists ────────────────────────────────

const STAFF_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD'];
const REVIEWERS_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'CUSTOM_SITE_LEAD'];
const APPROVERS_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER'];
const OVERRIDERS_LIST = ['ADMIN', 'ORG_ADMIN'];
const ALL_ROLES = [...STAFF_LIST, 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
const KINDS = ['inspection', 'audit', 'quick'];
const STAGES = ['scheduled', 'in_progress', 'submitted', 'closed', 'cancelled'];

const APPLIES: Record<string, string[]> = {
  start: ['inspection', 'audit'], reassign: ['inspection', 'audit'], submit: ['inspection', 'audit'], complete: ['quick'], hand_over: ['quick'],
  send_back: ['inspection', 'audit', 'quick'], close: ['inspection', 'audit'], review_close: ['quick'], cancel: ['inspection', 'audit', 'quick'],
  reopen: ['inspection', 'audit'], add_note: ['inspection', 'audit', 'quick'],
};
const FROM: Record<string, string[]> = {
  start: ['scheduled'], reassign: ['scheduled', 'in_progress'], submit: ['in_progress'], complete: ['in_progress'], hand_over: ['in_progress'],
  send_back: ['submitted'], close: ['submitted'], review_close: ['submitted'], cancel: ['scheduled', 'in_progress', 'submitted'], reopen: ['closed'],
  add_note: ['scheduled', 'in_progress', 'submitted', 'closed'],
};
const TO: Record<string, string | null> = {
  start: 'in_progress', submit: 'submitted', complete: 'closed', hand_over: 'submitted', review_close: 'closed', send_back: 'in_progress', close: 'closed', cancel: 'cancelled',
  reopen: 'in_progress', add_note: null, reassign: null,
};
const ACTOR_RULE: Record<string, string> = {
  start: 'conductor', submit: 'conductor', complete: 'conductor', send_back: 'reviewer', close: 'reviewer', hand_over: 'conductor', review_close: 'reviewer',
  reassign: 'any', cancel: 'any', reopen: 'any', add_note: 'any',
};
const NEEDS_NOTE = ['add_note', 'cancel', 'reassign', 'reopen', 'send_back'];
function oracleRoles(step: string, kind: string): string[] {
  switch (step) {
    case 'start': case 'submit': case 'reassign': case 'cancel': return REVIEWERS_LIST;
    case 'complete': case 'hand_over': case 'add_note': return STAFF_LIST;
    case 'review_close': return REVIEWERS_LIST;
    case 'send_back': case 'close': return kind === 'audit' ? APPROVERS_LIST : REVIEWERS_LIST;
    case 'reopen': return APPROVERS_LIST;
  }
  throw new Error(`unknown step ${step}`);
}

// ─── fixtures ──────────────────────────────────────────────────────────────

const NOW = Date.UTC(2026, 11, 5, 9, 30, 0);
const NOW_ISO = '2026-12-05T09:30:00.000Z';
const ITEMS = [
  { id: 'i1', text: 'Walkways are clear' },
  { id: 'i2', text: 'Guardrails are in place' },
  { id: 'i3', text: 'Fire extinguisher is tagged' },
];
const allAnswers = (value: string) => {
  const o: Record<string, { value: string }> = {};
  for (const i of ITEMS) o[i.id] = { value };
  return o;
};
const finding = (over: Record<string, any> = {}) => ({
  id: 'f1', item_id: 'i2', description: 'Guardrail missing on level 2', risk: 'High', owner_id: 'u-owner', due_date: '2026-12-20', ...over,
});
const doc = (over: Record<string, any> = {}): any => ({
  id: 'ins1', org_id: 'org1', project_id: 'proj', number: 'INS-2026-0007', kind: 'inspection', status: 'in_progress',
  title: 'Level 2 walk', conductor_id: 'c1', creator_id: 'p1', items: ITEMS, answers: allAnswers('pass'), findings: [],
  due_date: '2026-12-10', history: [], stage_times: { in_progress: NOW_ISO }, ...over,
});
const actor = (role: string, id = 'x9') => ({ id, name: 'Someone', role });
const baseNew = (over: Record<string, any> = {}) => ({
  kind: 'inspection', title: '  Level 2 walk ', project_id: 'proj', items: ITEMS, due_date: '2026-12-10', conductor_id: 'c1',
  scope: 'Whole floor', location: { text: 'Level 2' }, template: { id: 'cl_1', title: 'General', version: 2 }, ...over,
});

// ─── step decisions ────────────────────────────────────────────────────────

test('step decisions: stage x kind x step x role x relation x justification x readiness x note equal the house rules', () => {
  let checked = 0;
  let accepted = 0;
  for (const stage of STAGES) for (const step of Object.keys(APPLIES)) for (const kind of KINDS) for (const role of ALL_ROLES)
    for (const rel of ['conductor', 'other']) for (const j of [undefined, 'because the conductor is on leave'])
      for (const ready of [true, false]) for (const note of ['', 'because of the weather today']) {
        // a hand-over needs something to hand over: a failed item with its finding
        const handing = step === 'hand_over' ? { findings: [finding()], answers: ready ? { ...allAnswers('pass'), i2: { value: 'fail' } } : {} } : {};
        const d = doc({ kind, status: stage, answers: ready ? allAnswers('pass') : {}, ...handing });
        const a = actor(role, rel === 'conductor' ? 'c1' : 'x9');
        const r = prepareTransition({ doc: d, step: step as StepId, actor: a, now: NOW, note, justification: j, fields: { conductor_id: 'new-one' } });
        let want = true;
        let override = false;
        if (!FROM[step].includes(stage) || !APPLIES[step].includes(kind)) want = false;
        else if (!oracleRoles(step, kind).includes(role)) want = false;
        else {
          const rule = ACTOR_RULE[step];
          const violated = rule === 'conductor' ? rel !== 'conductor' : rule === 'reviewer' ? rel === 'conductor' : false;
          if (violated) { if (OVERRIDERS_LIST.includes(role) && j) override = true; else want = false; }
        }
        if (want && (step === 'submit' || step === 'complete' || step === 'hand_over') && !ready) want = false;
        // whoever can raise the actions completes the check instead of handing it over
        if (want && step === 'hand_over' && REVIEWERS_LIST.includes(role)) want = false;
        if (want && NEEDS_NOTE.includes(step) && note.trim().length < 5) want = false;
        const label = `${stage}/${step}/${kind}/${role}/${rel}/${j ? 'just' : 'nojust'}/${ready ? 'ready' : 'blank'}/${note ? 'note' : 'nonote'}`;
        assert.equal(r.ok, want, label);
        checked++;
        if (r.ok === true) {
          accepted++;
          assert.equal(r.from, stage, label);
          assert.equal(r.to, TO[step] ?? stage, `${label}: to`);
          assert.equal(r.override, override, `${label}: override`);
          assert.equal(r.log.override === true, override, `${label}: logged override`);
          assert.equal(r.log.action, step);
          assert.equal(r.log.from, stage);
          assert.equal(r.log.stage, r.to);
        }
      }
  assert.equal(checked, STAGES.length * 11 * KINDS.length * ALL_ROLES.length * 2 * 2 * 2 * 2);
  assert.ok(accepted > 500, `only ${accepted} combinations were accepted: the test would be vacuous`);
});

test('step decisions: what each step records and changes', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const withFindings = doc({
    answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'partial' } },
    findings: [finding({ item_id: 'i2' }), finding({ id: 'f2', item_id: 'i3', description: 'Extinguisher tag out of date' }), finding({ id: 'f3', item_id: 'i3', action_id: 'a0', action_ref: 'ACT-2026-0001' })],
  });
  const sub = prepareTransition({ doc: withFindings, step: 'submit', actor: sup, now: NOW, note: ' ready ' });
  assert.ok(sub.ok === true);
  if (sub.ok === true) {
    assert.equal(sub.to, 'submitted');
    assert.deepEqual(sub.record, { field: 'submission', value: { by: 'c1', note: 'ready' } });
    assert.equal((sub.patch.score as any).percent, 50);
    assert.deepEqual(sub.actions.map(f => f.id), ['f1', 'f2'], 'only findings with no action yet');
    assert.deepEqual(sub.log, { action: 'submit', from: 'in_progress', stage: 'submitted', user_id: 'c1', user_name: 'Someone', role: 'SUPERVISOR', timestamp: NOW_ISO, note: 'ready' });
  }
  const quick = prepareTransition({ doc: doc({ kind: 'quick', conductor_id: 'w1' }), step: 'complete', actor: actor('WORKER', 'w1'), now: NOW });
  assert.ok(quick.ok === true);
  if (quick.ok === true) {
    assert.equal(quick.to, 'closed');
    assert.deepEqual(quick.record, { field: 'closure', value: { by: 'w1' } });
    assert.equal((quick.patch.score as any).percent, 100);
    assert.deepEqual(quick.actions, []);
  }
  const sd = doc({ status: 'submitted' });
  const closed = prepareTransition({ doc: sd, step: 'close', actor: actor('HSE_OFFICER', 'r1'), now: NOW, note: 'Looks right' });
  assert.ok(closed.ok === true);
  if (closed.ok === true) assert.deepEqual(closed.record, { field: 'closure', value: { by: 'r1', note: 'Looks right' } });
  const closedBlank = prepareTransition({ doc: sd, step: 'close', actor: actor('HSE_OFFICER', 'r1'), now: NOW });
  assert.ok(closedBlank.ok === true);
  if (closedBlank.ok === true) assert.deepEqual(closedBlank.record, { field: 'closure', value: { by: 'r1' } });
  // an administrator who conducted it closes it only with a written justification, and the history says so
  const own = { doc: sd, step: 'close' as StepId, actor: actor('ADMIN', 'c1'), now: NOW };
  const refused = prepareTransition(own);
  assert.ok(refused.ok === false);
  assert.match((refused as any).reason, /override this with a written justification/);
  const through = prepareTransition({ ...own, justification: '  the only HSE person on site this week ' });
  assert.ok(through.ok === true);
  if (through.ok === true) {
    assert.equal(through.override, true);
    assert.equal(through.log.override, true);
    assert.equal(through.log.justification, 'the only HSE person on site this week');
  }
  // a note changes nothing but the history
  const note = prepareTransition({ doc: sd, step: 'add_note', actor: actor('WORKER'), now: NOW, note: '  gate code changed  ' });
  assert.ok(note.ok === true);
  if (note.ok === true) {
    assert.equal(note.to, 'submitted');
    assert.deepEqual(note.patch, {});
    assert.equal(note.record, undefined);
    assert.equal(note.log.note, 'gate code changed');
  }
  // the other steps move the stage and nothing else
  for (const [step, from, to, role] of [['send_back', 'submitted', 'in_progress', 'HSE_MANAGER'], ['cancel', 'scheduled', 'cancelled', 'HSE_MANAGER'], ['reopen', 'closed', 'in_progress', 'HSE_MANAGER']] as const) {
    const r = prepareTransition({ doc: doc({ status: from }), step, actor: actor(role, 'm1'), now: NOW, note: 'because the plan changed' });
    assert.ok(r.ok === true, step);
    if (r.ok === true) { assert.equal(r.to, to); assert.deepEqual(r.patch, {}); assert.equal(r.record, undefined); }
  }
  const start = prepareTransition({ doc: doc({ status: 'scheduled' }), step: 'start', actor: sup, now: NOW });
  assert.ok(start.ok === true);
});

test('step decisions: the refusals say why', () => {
  const reason = (r: any) => (r.ok === false ? r.reason : 'ACCEPTED');
  const sup = actor('SUPERVISOR', 'c1');
  assert.equal(reason(prepareTransition({ doc: doc({ number: undefined }), step: 'submit', actor: sup, now: NOW })), LEGACY_MESSAGE);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'Ongoing' }), step: 'submit', actor: sup, now: NOW })), /unrecognised status/);
  assert.match(reason(prepareTransition({ doc: doc(), step: 'nonsense' as any, actor: sup, now: NOW })), /Unknown step/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'closed' }), step: 'submit', actor: sup, now: NOW })), /not available while it is closed/);
  assert.match(reason(prepareTransition({ doc: doc({ kind: 'quick' }), step: 'submit', actor: sup, now: NOW })), /does not apply to a quick check/);
  assert.match(reason(prepareTransition({ doc: doc({ answers: {} }), step: 'submit', actor: sup, now: NOW })), /3 of 3 items are not answered/);
  assert.match(reason(prepareTransition({ doc: doc({ answers: { ...allAnswers('pass'), i2: { value: 'fail' } } }), step: 'submit', actor: sup, now: NOW })), /1 failed or partial item has no finding/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'submitted' }), step: 'send_back', actor: actor('HSE_MANAGER', 'm1'), now: NOW })), /written note is required \(at least 5/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'submitted' }), step: 'add_note', actor: sup, now: NOW, note: 'x'.repeat(1001) })), /too long/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'submitted' }), step: 'close', actor: actor('CLIENT_VIEWER'), now: NOW })), /Your role \(CLIENT_VIEWER\) cannot close/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'scheduled', items: [] }), step: 'start', actor: sup, now: NOW })), /no items/);
  assert.match(reason(prepareTransition({ doc: doc({ status: 'scheduled', conductor_id: undefined }), step: 'start', actor: sup, now: NOW })), /No conductor is assigned|Nobody is assigned/);
});

test('step decisions: changing the conductor', () => {
  const mgr = actor('HSE_MANAGER', 'm1');
  const go = (conductor_id: any, context?: any) => prepareTransition({ doc: doc(), step: 'reassign', actor: mgr, now: NOW, note: 'on leave this week', fields: { conductor_id }, context });
  assert.match((go('') as any).reason, /Choose the new conductor/);
  assert.match((go('c1') as any).reason, /already the conductor/);
  assert.match((go('x'.repeat(129)) as any).reason, /not valid/);
  const people = { 'new-one': { role: 'INSPECTOR', status: 'active' }, w2: { role: 'WORKER' }, gone: { role: 'INSPECTOR', status: 'inactive' }, viewer: { role: 'CLIENT_VIEWER' } };
  assert.match((go('nobody', { people }) as any).reason, /not in this organisation/);
  assert.match((go('gone', { people }) as any).reason, /not active/);
  assert.match((go('w2', { people }) as any).reason, /cannot conduct an inspection/);
  assert.match((go('viewer', { people }) as any).reason, /cannot conduct an inspection/);
  const ok = go('new-one', { people });
  assert.ok(ok.ok === true);
  if (ok.ok === true) {
    assert.deepEqual(ok.patch, { conductor_id: 'new-one' });
    assert.deepEqual(ok.log.changes, { conductor_id: { from: 'c1', to: 'new-one' } });
    assert.equal(ok.to, 'in_progress');
  }
  assert.ok(go('new-one').ok === true, 'without a list of people the id is taken as given');
  // a quick check can be given to anyone on staff, an inspection not to a worker: the people list decides per kind
  assert.ok(prepareTransition({ doc: doc({ kind: 'audit', status: 'scheduled' }), step: 'reassign', actor: mgr, now: NOW, note: 'on leave this week', fields: { conductor_id: 'w2' }, context: { people } }).ok === false);
});

// ─── a new record ──────────────────────────────────────────────────────────

test('new record: what is accepted, cleaned and refused', () => {
  const planner = actor('HSE_OFFICER', 'p1');
  const ok = validateNewInspection({ ...baseNew(), status: 'closed', number: 'INS-1', org_id: 'org9', answers: { i1: { value: 'pass' } }, history: [{ x: 1 }], findings: [finding()] }, 'scheduled', planner);
  assert.ok(ok.ok === true);
  if (ok.ok === true) {
    assert.deepEqual(Object.keys(ok.value).sort(), [...M.CONTENT_KEYS].sort(), 'only the fields a person chooses, nothing the system sets');
    assert.equal(ok.value.title, 'Level 2 walk');
    assert.deepEqual(ok.value.items, ITEMS);
    assert.deepEqual(ok.value.location, { text: 'Level 2' });
    assert.deepEqual(ok.value.template, { id: 'cl_1', title: 'General', version: 2 });
  }
  const problems = (raw: any, stage: any = 'scheduled', who: any = planner, ctx?: any) => {
    const r = validateNewInspection(raw, stage, who, ctx);
    return r.ok === false ? r.problems.join(' | ') : 'ACCEPTED';
  };
  const cases: Array<[string, any, RegExp]> = [
    ['no kind', baseNew({ kind: undefined }), /Choose what kind/],
    ['a made-up kind', baseNew({ kind: 'drill' }), /Choose what kind/],
    ['no title', baseNew({ title: '   ' }), /Give it a title/],
    ['a long title', baseNew({ title: 'x'.repeat(201) }), /title is too long/],
    ['no project', baseNew({ project_id: '' }), /project must be selected/],
    ['a long project id', baseNew({ project_id: 'p'.repeat(129) }), /project is not valid/],
    ['no checklist', baseNew({ items: [] }), /at least one item/],
    ['items that are not a list', baseNew({ items: 'abc' }), /at least one item/],
    ['too many items', baseNew({ items: Array.from({ length: 201 }, (_, i) => ({ id: `x${i}`, text: 'a' })) }), /Too many checklist items/],
    ['two items with one id', baseNew({ items: [{ id: 'a', text: 'one' }, { id: 'a', text: 'two' }] }), /share the id "a"/],
    ['an item with no text', baseNew({ items: [{ id: 'a', text: ' ' }] }), /Item 1 has no text/],
    ['an item with a long text', baseNew({ items: [{ id: 'a', text: 'x'.repeat(2001) }] }), /Item 1 is too long/],
    ['an item with a bad section', baseNew({ items: [{ id: 'a', text: 'one', section: 5 }] }), /"section" is not valid/],
    ['no due date', baseNew({ due_date: undefined }), /Choose the day it is due/],
    ['an impossible due date', baseNew({ due_date: '2026-02-30' }), /due date must be a real date/],
    ['a long scope', baseNew({ scope: 'x'.repeat(2001) }), /scope is too long/],
    ['a location that is not an object', baseNew({ location: 'Level 2' }), /location is not valid/],
    ['a template with no id', baseNew({ template: { title: 'x' } }), /template is not valid/],
    ['a template version of 0', baseNew({ template: { id: 'a', title: 'x', version: 0 } }), /template is not valid/],
    ['a template version of 1.5', baseNew({ template: { id: 'a', title: 'x', version: 1.5 } }), /template is not valid/],
    ['scheduled with no conductor', baseNew({ conductor_id: undefined }), /Choose who will conduct it/],
  ];
  for (const [what, raw, re] of cases) assert.match(problems(raw), re, what);
  for (const bad of ['a.b', 'a/b', 'a[0]', 'a]b', 'a~b', 'a*b', 'a`b', '']) assert.match(problems(baseNew({ items: [{ id: bad, text: 'one' }] })), /has no valid id/, `item id "${bad}"`);
  // who may make which kind, and in which stage
  assert.match(problems(baseNew(), 'scheduled', actor('WORKER', 'w1')), /Your role \(WORKER\) cannot create an inspection/);
  assert.match(problems(baseNew(), 'scheduled', actor('CLIENT_VIEWER')), /cannot create an inspection/);
  assert.match(problems(baseNew({ kind: 'audit' }), 'scheduled', actor('SUPERVISOR', 's1')), /ACCEPTED/);
  assert.match(problems(baseNew({ kind: 'quick', due_date: undefined, conductor_id: undefined }), 'scheduled', actor('WORKER', 'w1')), /cannot be created as scheduled/);
  assert.match(problems(baseNew({ kind: 'quick', due_date: undefined, conductor_id: undefined }), 'in_progress', actor('WORKER', 'w1')), /ACCEPTED/);
  assert.match(problems(baseNew(), 'closed' as any), /cannot be created as closed/);
  // the conductor
  assert.match(problems(baseNew({ conductor_id: 'c2' }), 'in_progress', actor('SUPERVISOR', 'c1')), /Whoever starts it now must be its conductor/);
  assert.match(problems(baseNew({ conductor_id: undefined }), 'in_progress', actor('SUPERVISOR', 'c1')), /ACCEPTED/);
  assert.match(problems(baseNew({ kind: 'quick', due_date: undefined, conductor_id: 'c2' }), 'in_progress', actor('WORKER', 'w1')), /conducted by whoever makes it/);
  const people = { c1: { role: 'SUPERVISOR', status: 'active' }, w1: { role: 'WORKER' }, gone: { role: 'INSPECTOR', status: 'inactive' } };
  assert.match(problems(baseNew({ conductor_id: 'zz' }), 'scheduled', planner, { people }), /not in this organisation/);
  assert.match(problems(baseNew({ conductor_id: 'gone' }), 'scheduled', planner, { people }), /not active/);
  assert.match(problems(baseNew({ conductor_id: 'w1' }), 'scheduled', planner, { people }), /role cannot conduct an inspection/);
  assert.match(problems(baseNew({ conductor_id: 'c1' }), 'scheduled', planner, { people }), /ACCEPTED/);
  // canCreate
  for (const role of ALL_ROLES) {
    assert.equal(canCreate('inspection', actor(role)), REVIEWERS_LIST.includes(role), `inspection/${role}`);
    assert.equal(canCreate('audit', actor(role)), REVIEWERS_LIST.includes(role), `audit/${role}`);
    assert.equal(canCreate('quick', actor(role)), STAFF_LIST.includes(role), `quick/${role}`);
  }
  // every problem is reported, not only the first
  assert.ok(problems({ kind: 'x' }).split(' | ').length >= 4);
});

test('new record: the document that is written', () => {
  const planner = actor('HSE_OFFICER', 'p1');
  const v = validateNewInspection(baseNew(), 'scheduled', planner);
  assert.ok(v.ok === true);
  const built = buildNewInspection({ orgId: 'org1', actor: planner, content: (v as any).value, status: 'scheduled', year: 2026, n: 7, now: NOW });
  const i: any = built.inspection;
  assert.equal(i.number, 'INS-2026-0007');
  assert.equal(i.inspection_year, 2026);
  assert.equal(i.status, 'scheduled');
  assert.equal(i.org_id, 'org1');
  assert.equal(i.creator_id, 'p1');
  assert.equal(i.conductor_id, 'c1');
  assert.deepEqual(i.answers, {});
  assert.deepEqual(i.findings, []);
  assert.deepEqual(i.history, [{ action: 'create', from: 'scheduled', stage: 'scheduled', user_id: 'p1', user_name: 'Someone', role: 'HSE_OFFICER', timestamp: NOW_ISO }]);
  assert.deepEqual(i.stage_times, { scheduled: SERVER_TIME });
  for (const k of ['last_transition_at', 'created_at', 'updated_at']) assert.equal(isSentinel(i[k]), true, `${k} is the server's time, not the device's`);
  assert.deepEqual(built.counter, { docId: 'ins_org1_2026', org_id: 'org1', year: 2026, value: 7 });
  for (const k of Object.keys(i)) assert.ok((M.CREATE_KEYS as readonly string[]).includes(k), `${k} is a known field`);
  for (const k of ['org_id', 'number', 'inspection_year', 'status', 'creator_id', 'answers', 'findings', 'history', 'stage_times', 'last_transition_at', 'created_at', 'updated_at']) assert.ok(k in i, `${k} is set`);
  // the number follows the kind; a quick check and a record started at once are conducted by whoever makes them
  const audit = buildNewInspection({ orgId: 'org1', actor: planner, content: { ...(v as any).value, kind: 'audit' }, status: 'scheduled', year: 2026, n: 12, now: NOW });
  assert.equal((audit.inspection as any).number, 'AUD-2026-0012');
  assert.equal(audit.counter.docId, 'aud_org1_2026');
  const quick = buildNewInspection({ orgId: 'org1', actor: actor('WORKER', 'w1'), content: { kind: 'quick', title: 't', project_id: 'proj', items: ITEMS }, status: 'in_progress', year: 2027, n: 1, now: NOW });
  assert.equal((quick.inspection as any).number, 'CHK-2027-0001');
  assert.equal((quick.inspection as any).conductor_id, 'w1');
  assert.equal(quick.counter.docId, 'chk_org1_2027');
  assert.deepEqual((quick.inspection as any).stage_times, { in_progress: SERVER_TIME });
  assert.equal((quick.inspection as any).status, 'in_progress');
  // whatever the content says, a quick check is conducted by whoever makes it
  const stolen = buildNewInspection({ orgId: 'org1', actor: actor('WORKER', 'w1'), content: { kind: 'quick', title: 't', project_id: 'proj', items: ITEMS, conductor_id: 'someone-else' }, status: 'in_progress', year: 2027, n: 2, now: NOW });
  assert.equal((stolen.inspection as any).conductor_id, 'w1');
  const now = buildNewInspection({ orgId: 'org1', actor: actor('SUPERVISOR', 's1'), content: { kind: 'inspection', title: 't', project_id: 'proj', items: ITEMS, due_date: '2026-12-10' }, status: 'in_progress', year: 2026, n: 8, now: NOW });
  assert.equal((now.inspection as any).conductor_id, 's1');
  assert.equal((now.inspection as any).status, 'in_progress');
  // a field that is not a content field never gets through
  const sneaky = buildNewInspection({ orgId: 'org1', actor: planner, content: { ...(v as any).value, status: 'closed', number: 'X', answers: { i1: { value: 'pass' } }, creator_id: 'someone-else', score: { percent: 100 }, closure: { by: 'x' }, submission: { by: 'y' }, evil: true, findings: [finding()], history: [{ action: 'forged' }] }, status: 'scheduled', year: 2026, n: 9, now: NOW });
  for (const k of Object.keys(sneaky.inspection)) assert.ok((M.CREATE_KEYS as readonly string[]).includes(k), `${k} got into a new record`);
  for (const k of ['score', 'closure', 'submission', 'evil']) assert.equal(k in sneaky.inspection, false, `${k} cannot be set when a record is made`);
  assert.deepEqual((sneaky.inspection as any).findings, []);
  assert.equal((sneaky.inspection as any).history.length, 1);
  assert.equal((sneaky.inspection as any).status, 'scheduled');
  assert.equal((sneaky.inspection as any).number, 'INS-2026-0009');
  assert.equal((sneaky.inspection as any).creator_id, 'p1');
  assert.deepEqual((sneaky.inspection as any).answers, {});
});

// ─── a whole life ──────────────────────────────────────────────────────────

const FIXED = '2026-12-05T09:30:00.000Z';
const resolve = (s: any) => (s.__sentinel === 'serverTimestamp' ? FIXED : s);
const apply = (d: any, update: Record<string, unknown>) => applyUpdate(d, update, resolve);

test('a whole life: every step appends one history entry, nothing earlier changes, and the findings end up linked to their actions', () => {
  const planner = actor('HSE_OFFICER', 'p1');
  const sup = actor('SUPERVISOR', 'c1');
  const mgr = actor('HSE_MANAGER', 'm1');
  const v = validateNewInspection(baseNew(), 'scheduled', planner);
  assert.ok(v.ok === true);
  const built = buildNewInspection({ orgId: 'org1', actor: planner, content: (v as any).value, status: 'scheduled', year: 2026, n: 7, now: NOW });
  let d: any = apply({ id: 'ins1' }, built.inspection);
  assert.equal(d.created_at, FIXED);

  const go = (step: StepId, who: any, extra: Record<string, any> = {}) => {
    const r = prepareTransition({ doc: d, step, actor: who, now: NOW, ...extra });
    assert.ok(r.ok === true, `${step}: ${r.ok === false ? r.reason : ''}`);
    if (r.ok !== true) throw new Error('unreachable');
    let links;
    if (r.actions.length) {
      const plan = planFindingActions({ doc: d, actor: who, findings: r.actions, year: 2026, startN: ++counter, ids: r.actions.map((_, i) => `act-${d.history.length}-${i}`), now: NOW });
      assert.ok(plan.ok === true);
      if (plan.ok !== true) throw new Error('unreachable');
      links = plan.links;
      counter = plan.counterValue as number;
      made.push(...plan.actions);
    }
    const before = d;
    d = apply(d, planTransitionWrite(d, r, links).update);
    assert.equal(d.history.length, before.history.length + 1, `${step}: one entry`);
    assert.deepEqual(d.history.slice(0, -1), before.history, `${step}: the earlier history is untouched`);
    assert.deepEqual(d.history[d.history.length - 1], r.log, `${step}: the entry is the decision`);
    assert.equal(d.status, r.to, `${step}: status`);
    assert.deepEqual(d.items, before.items, `${step}: the checklist is a copy that does not change`);
    assert.equal(d.title, before.title);
    assert.equal(d.last_transition_at, FIXED);
    if (r.to === r.from) assert.deepEqual(Object.keys(d.stage_times).sort(), Object.keys(before.stage_times).sort(), `${step}: no new stage time when the stage stays`);
    else assert.equal(d.stage_times[r.to], FIXED, `${step}: the new stage is timed`);
    return r;
  };
  const save = (next: any) => {
    const s = validateSave(d, sup, next);
    assert.ok(s.ok === true, `save: ${s.ok === false ? s.reason : ''}`);
    const p = planSaveWrite(d, s as any);
    d = apply(d, p.update);
    return p;
  };
  let counter = 40;
  const made: Array<{ id: string; action: any }> = [];

  go('start', sup);
  save({ answers: { i1: { value: 'pass' }, i2: { value: 'fail', note: 'rail gone' }, i3: { value: 'pass' } }, findings: [finding({ item_id: 'i2' })] });
  assert.equal(d.answers.i2.value, 'fail');
  const sub = go('submit', sup, { note: 'done' });
  assert.equal(d.status, 'submitted');
  assert.deepEqual(d.submission, { by: 'c1', note: 'done', at: FIXED });
  assert.equal(d.score.percent, 66.7);
  assert.equal(made.length, 1);
  assert.equal(d.findings[0].action_id, made[0].id);
  assert.equal(d.findings[0].action_ref, 'ACT-2026-0041');
  assert.equal(counter, 41);
  assert.ok(sub.ok);

  go('send_back', mgr, { note: 'add the missing photo and one more finding' });
  assert.equal(d.status, 'in_progress');
  // the finding that has an action is locked; a new finding is fine
  const locked = validateSave(d, sup, { findings: [finding({ item_id: 'i2', description: 'Changed my mind about the rail' })] });
  assert.ok(locked.ok === false);
  save({ findings: [d.findings[0], finding({ id: 'f2', item_id: 'i3', description: 'Extinguisher tag out of date', risk: 'Low' })] });
  go('submit', sup);
  assert.equal(made.length, 2, 'only the new finding became an action');
  assert.equal(made[1].action.number, 'ACT-2026-0042');
  assert.equal(d.findings[0].action_id, made[0].id, 'the first link is kept');
  assert.equal(d.findings[1].action_id, made[1].id);

  go('close', mgr);
  assert.deepEqual(d.closure, { by: 'm1', at: FIXED });
  go('add_note', actor('WORKER', 'w1'), { note: 'fixed the extinguisher tag' });
  assert.equal(d.status, 'closed');
  go('reopen', mgr, { note: 'the client asked for another look' });
  assert.equal(d.status, 'in_progress');
  go('cancel', mgr, { note: 'the client withdrew the request' });
  assert.equal(d.status, 'cancelled');
  assert.equal(d.history.length, 9, 'create, start, submit, send back, submit, close, note, reopen, cancel');
  // nothing leaves cancelled
  for (const step of Object.keys(APPLIES)) assert.ok(prepareTransition({ doc: d, step: step as StepId, actor: actor('ADMIN', 'x9'), now: NOW, note: 'a long enough note', justification: 'a long enough justification', fields: { conductor_id: 'zz' } }).ok === false, step);
});

test('write plans: a step writes only what it should, and a stage that stays gets no new stage time', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const r = prepareTransition({ doc: doc(), step: 'submit', actor: sup, now: NOW });
  assert.ok(r.ok === true);
  const { update } = planTransitionWrite(doc(), r as any);
  assert.deepEqual(Object.keys(update).sort(), ['history', 'last_transition_at', 'score', 'stage_times.submitted', 'status', 'submission', 'updated_at']);
  assert.equal(update.last_transition_at, SERVER_TIME);
  assert.deepEqual(update.submission, { by: 'c1', at: SERVER_TIME });
  const note = prepareTransition({ doc: doc(), step: 'add_note', actor: sup, now: NOW, note: 'a plain note' });
  assert.deepEqual(Object.keys(planTransitionWrite(doc(), note as any).update).sort(), ['history', 'last_transition_at', 'updated_at']);
  const reassigned = prepareTransition({ doc: doc(), step: 'reassign', actor: actor('HSE_MANAGER', 'm1'), now: NOW, note: 'on leave', fields: { conductor_id: 'c2' } });
  assert.deepEqual(Object.keys(planTransitionWrite(doc(), reassigned as any).update).sort(), ['conductor_id', 'history', 'last_transition_at', 'updated_at']);
  // links are written into the findings, the others untouched
  const d = doc({ findings: [finding(), finding({ id: 'f2', item_id: 'i3' })] });
  const w = planTransitionWrite(d, r as any, { f2: { action_id: 'a9', action_ref: 'ACT-2026-0009' } });
  assert.deepEqual((w.update.findings as any[]).map(f => f.action_id), [undefined, 'a9']);
  assert.equal('findings' in planTransitionWrite(d, r as any, {}).update, false, 'no links, no findings write');
});

// ─── saving answers and findings ───────────────────────────────────────────

test('saving: only the conductor, only while in progress, only valid answers', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const d = doc({ answers: {}, findings: [] });
  const fail = (who: any, next: any, doc_: any = d) => { const r = validateSave(doc_, who, next); return r.ok === false ? r.reason : 'ACCEPTED'; };
  const ok = validateSave(d, sup, { answers: { i1: { value: 'pass', note: ' fine ' } } });
  assert.ok(ok.ok === true);
  assert.deepEqual((ok as any).answers, { i1: { value: 'pass', note: 'fine' } });
  assert.match(fail(actor('SUPERVISOR', 'x9'), { answers: {} }), /Only the conductor/);
  assert.match(fail(actor('ADMIN', 'x9'), { answers: {} }), /Only the conductor/, 'an administrator changes the conductor instead');
  assert.match(fail(actor('WORKER', 'c1'), { answers: {} }), /Only the conductor/, 'the id matches but the role cannot conduct an inspection');
  assert.match(fail(sup, { answers: {} }, doc({ conductor_id: undefined })), /Only the conductor/);
  for (const stage of ['scheduled', 'submitted', 'closed', 'cancelled']) assert.match(fail(sup, { answers: {} }, doc({ status: stage })), /only while it is in progress/, stage);
  assert.equal(fail(sup, { answers: {} }, doc({ number: undefined })), LEGACY_MESSAGE);
  assert.match(fail(sup, {}), /nothing to save/);
  assert.match(fail(sup, { answers: { zz: { value: 'pass' } } }), /not in this checklist/);
  assert.match(fail(sup, { answers: { i1: { value: 'maybe' } } }), /pass, fail, partial or not applicable/);
  assert.match(fail(sup, { answers: { i1: { value: 'pass', extra: 1 } } } as any), /answer is not valid/);
  assert.match(fail(sup, { answers: { i1: 'pass' } } as any), /answer is not valid/);
  assert.match(fail(sup, { answers: { i1: { value: 'pass', note: 'x'.repeat(1001) } } }), /too long/);
  assert.match(fail(sup, { answers: [] } as any), /answers are not valid|answer is not valid|ACCEPTED/);
  // a quick check is saved by its conductor, a worker
  assert.ok(validateSave(doc({ kind: 'quick', conductor_id: 'w1' }), actor('WORKER', 'w1'), { answers: { i1: { value: 'na' } } }).ok === true);
});

test('saving: findings', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const d = doc({ answers: {}, findings: [finding({ action_id: 'a1', action_ref: 'ACT-2026-0001' })] });
  const linked = d.findings[0];
  const res = (next: any, doc_: any = d) => { const r = validateSave(doc_, sup, { findings: next }); return r.ok === false ? r.reason : 'ACCEPTED'; };
  assert.equal(res([linked]), 'ACCEPTED', 'a locked finding sent back as it was');
  assert.equal(res([linked, finding({ id: 'f2', item_id: undefined, description: '', risk: '', owner_id: '', due_date: '' })]), 'ACCEPTED', 'a draft finding may be unfinished');
  assert.match(res([{ ...linked, description: 'edited' }]), /already has an action cannot be changed/);
  assert.match(res([{ ...linked, risk: 'Low' }]), /already has an action cannot be changed/);
  assert.match(res([]), /already has an action cannot be removed/);
  assert.match(res([linked, finding({ id: 'f2', action_id: 'forged', action_ref: 'ACT-2026-9999' })]), /link between a finding and its action cannot be set/);
  assert.match(res([linked, finding({ id: 'f2', action_ref: 'ACT-2026-9999' })]), /cannot be set/);
  assert.match(res([{ ...linked, action_id: 'forged' }]), /cannot be set/);
  assert.match(res([linked, finding({ id: 'f2', item_id: 'nope' })]), /not in this checklist/);
  assert.match(res([linked, finding({ id: 'f1' })]), /share an id|cannot be changed|cannot be set/);
  assert.match(res([linked, finding({ id: 'f2' }), finding({ id: 'f2' })]), /share an id/);
  assert.match(res([linked, finding({ id: '' })]), /no valid id/);
  assert.match(res([linked, finding({ id: 'f2', evidence: [{ url: 'http://files.example/a.jpg' }] })]), /https link/);
  assert.match(res([linked, finding({ id: 'f2', evidence: [{ url: 'https://files.example/a.jpg', name: 'x'.repeat(201) }] })]), /evidence name is too long/);
  assert.match(res([linked, finding({ id: 'f2', evidence: Array.from({ length: 21 }, () => ({ url: 'https://files.example/a.jpg' })) })]), /too many pieces of evidence/);
  assert.match(res([linked, finding({ id: 'f2', description: 'x'.repeat(2001) })]), /description is not valid/);
  assert.match(res([linked, finding({ id: 'f2', risk: 'x'.repeat(21) })]), /risk is not valid/);
  assert.match(res([linked, finding({ id: 'f2', due_date: '2026-12-20T00:00:00Z' })]), /due date is not valid/);
  assert.match(res(Array.from({ length: 101 }, (_, i) => finding({ id: `g${i}` }))), /not valid \(at most 100\)/);
  assert.match(res('nope' as any), /not valid/);
  // a finding with a good https link is accepted and kept
  const withEvidence = validateSave(doc({ answers: {}, findings: [] }), sup, { findings: [finding({ evidence: [{ url: 'https://files.example/a.jpg', name: 'a.jpg' }] })] });
  assert.ok(withEvidence.ok === true);
  assert.deepEqual((withEvidence as any).findings[0].evidence, [{ url: 'https://files.example/a.jpg', name: 'a.jpg' }]);
});

test('saving: what is written, field by field', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const save = (d: any, next: any) => {
    const v = validateSave(d, sup, next);
    assert.ok(v.ok === true, v.ok === false ? v.reason : '');
    return planSaveWrite(d, v as any);
  };
  const d0 = doc({ answers: {}, findings: [] });
  const a = save(d0, { answers: { i1: { value: 'pass' } } });
  assert.equal(a.changed, true);
  assert.deepEqual(Object.keys(a.update).sort(), ['answers.i1', 'updated_at']);
  assert.equal(a.update.updated_at, SERVER_TIME);
  const d1 = apply(d0, a.update);
  // a second answer touches only its own path; the first is not rewritten
  const b = save(d1, { answers: { i1: { value: 'pass' }, i2: { value: 'fail', note: 'gone' } } });
  assert.deepEqual(Object.keys(b.update).sort(), ['answers.i2', 'updated_at']);
  const d2 = apply(d1, b.update);
  assert.deepEqual(d2.answers, { i1: { value: 'pass' }, i2: { value: 'fail', note: 'gone' } });
  // changing one answer touches one leaf; clearing a note deletes it; clearing an answer deletes the answer
  const c = save(d2, { answers: { i1: { value: 'fail' }, i2: { value: 'fail' } } });
  assert.deepEqual(Object.keys(c.update).sort(), ['answers.i1.value', 'answers.i2.note', 'updated_at']);
  assert.equal(isSentinel(c.update['answers.i2.note']) && (c.update['answers.i2.note'] as any).__sentinel, 'deleteField');
  const d3 = apply(d2, c.update);
  assert.deepEqual(d3.answers, { i1: { value: 'fail' }, i2: { value: 'fail' } });
  const e = save(d3, { answers: { i2: { value: 'fail' } } });
  assert.deepEqual(Object.keys(e.update).sort(), ['answers.i1', 'updated_at']);
  assert.deepEqual(apply(d3, e.update).answers, { i2: { value: 'fail' } });
  // findings are written as a whole list, and only when they changed
  const f = save(d3, { findings: [finding()] });
  assert.deepEqual(Object.keys(f.update).sort(), ['findings', 'updated_at']);
  const d4 = apply(d3, f.update);
  const same = save(d4, { findings: [finding()], answers: d4.answers });
  assert.equal(same.changed, false, 'nothing changed, nothing written');
  assert.deepEqual(same.update, {});
  assert.deepEqual(Object.keys(save(d4, { answers: { i1: { value: 'fail' }, i2: { value: 'fail' } } }).update), [], 'the same answers again');
});

// ─── findings become actions ───────────────────────────────────────────────

test('findings become actions: what is made, numbered and linked', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const fs = [
    finding({ id: 'f1', item_id: 'i2', risk: 'Critical', description: 'Guardrail missing on level 2\nsecond line', due_date: '2026-12-08' }),
    finding({ id: 'f2', item_id: undefined, risk: 'Low', description: 'Housekeeping near the stairs', owner_id: 'u-2', due_date: '2027-01-15' }),
  ];
  const plan = planFindingActions({ doc: doc(), actor: sup, findings: fs, year: 2026, startN: 41, ids: ['A1', 'A2'], now: NOW });
  assert.ok(plan.ok === true);
  if (plan.ok !== true) return;
  assert.equal(plan.counterValue, 42);
  assert.deepEqual(plan.links, { f1: { action_id: 'A1', action_ref: 'ACT-2026-0041' }, f2: { action_id: 'A2', action_ref: 'ACT-2026-0042' } });
  const [a1, a2] = plan.actions.map(x => x.action as any);
  assert.deepEqual(plan.actions.map(x => x.id), ['A1', 'A2']);
  assert.equal(a1.title, 'INS-2026-0007: Guardrail missing on level 2');
  assert.match(a1.description, /Checklist item: Guardrails are in place\nFinding: Guardrail missing on level 2\nsecond line\nRaised from inspection INS-2026-0007 \(Level 2 walk\)\./);
  assert.equal(a1.kind, 'corrective');
  assert.equal(a1.priority, 'critical');
  assert.equal(a1.owner_id, 'u-owner');
  assert.equal(a1.due_date, '2026-12-08');
  assert.deepEqual(a1.source, { type: 'inspection', id: 'ins1', ref: 'INS-2026-0007', item: 'f1' });
  assert.equal(a1.project_id, 'proj');
  assert.equal(a1.org_id, 'org1');
  assert.equal(a1.status, 'OPEN');
  assert.equal(a1.creator_id, 'c1');
  assert.equal(a1.number, 'ACT-2026-0041');
  assert.equal(a1.action_year, 2026);
  assert.equal(a2.priority, 'low');
  assert.doesNotMatch(a2.description, /Checklist item/, 'a general observation has no item');
  assert.equal(a2.number, 'ACT-2026-0042');
  assert.equal(a2.history.length, 1);
  assert.equal(isSentinel(a2.created_at), true);
  // each priority, each kind of source
  for (const [risk, priority] of [['Low', 'low'], ['Medium', 'medium'], ['High', 'high'], ['Critical', 'critical']]) {
    const p = planFindingActions({ doc: doc(), actor: sup, findings: [finding({ risk })], year: 2026, startN: 1, ids: ['X'], now: NOW });
    assert.equal((p as any).actions[0].action.priority, priority, risk);
  }
  for (const [kind, source] of [['inspection', 'inspection'], ['audit', 'audit'], ['quick', 'inspection']]) {
    const p = planFindingActions({ doc: doc({ kind }), actor: sup, findings: [finding()], year: 2026, startN: 1, ids: ['X'], now: NOW });
    assert.equal((p as any).actions[0].action.source.type, source, kind);
  }
  // a long finding is cut to fit the title and description limits
  const long = planFindingActions({ doc: doc(), actor: sup, findings: [finding({ description: 'x'.repeat(1990) })], year: 2026, startN: 1, ids: ['X'], now: NOW });
  assert.ok(long.ok === true);
  assert.ok(((long as any).actions[0].action.title as string).length <= 200);
  assert.ok(((long as any).actions[0].action.description as string).length <= 4000);
  // nothing to make, nothing to write
  assert.deepEqual(planFindingActions({ doc: doc(), actor: sup, findings: [], year: 2026, startN: 5, ids: [], now: NOW }), { ok: true, actions: [], links: {}, counterValue: null });
});

test('findings become actions: a finding the Actions module would refuse refuses the whole step', () => {
  const sup = actor('SUPERVISOR', 'c1');
  const plan = (over: Record<string, any>, d: any = doc(), ids = ['A']) => planFindingActions({ doc: d, actor: sup, findings: [finding(over)], year: 2026, startN: 1, ids, now: NOW });
  const reason = (p: any) => (p.ok === false ? p.reason : 'ACCEPTED');
  assert.match(reason(plan({ risk: 'Severe' })), /no valid risk/);
  assert.match(reason(plan({ owner_id: '' })), /Choose who is responsible/);
  assert.match(reason(plan({ due_date: 'soon' })), /Choose a due date/);
  assert.match(reason(plan({}, doc({ project_id: undefined }))), /missing its id, organisation, project or number/);
  assert.match(reason(plan({}, doc({ number: undefined }))), /missing its id, organisation, project or number/);
  assert.match(reason(plan({}, doc(), [])), /one action id for each finding/);
  assert.match(reason(plan({}, doc({ id: undefined }))), /missing its id/);
});

// ─── who is told ───────────────────────────────────────────────────────────

const USERS: NotifyUser[] = [
  { id: 'c1', org_id: 'org1', role: 'SUPERVISOR' },
  { id: 'c2', org_id: 'org1', role: 'INSPECTOR' },
  { id: 'p1', org_id: 'org1', role: 'HSE_OFFICER' },
  { id: 'm1', org_id: 'org1', role: 'HSE_MANAGER', project_ids: ['proj'] },
  { id: 'm2', org_id: 'org1', role: 'HSE_MANAGER', project_ids: ['elsewhere'] },
  { id: 'm3', org_id: 'org1', role: 'HSE_MANAGER', project_ids: ['proj'], status: 'inactive' },
  { id: 'a1', org_id: 'org1', role: 'ORG_ADMIN' },
  { id: 'x1', org_id: 'org2', role: 'HSE_MANAGER', project_ids: ['proj'] },
];
const INSP = { id: 'ins1', org_id: 'org1', project_id: 'proj', number: 'INS-2026-0007', kind: 'inspection', title: 'Level 2 walk', conductor_id: 'c1', creator_id: 'p1' };
const told = (step: any, actorId: string, over: Record<string, any> = {}, users = USERS) => planNotifications({ inspection: { ...INSP, ...over.inspection }, step, actorId, users, note: over.note, prevConductorId: over.prev });

test('who is told: each step reaches the people the table says, never the person who took it', () => {
  const ids = (n: any[]) => n.map(x => x.user_id).sort();
  assert.deepEqual(ids(told('create', 'p1')), ['c1']);
  assert.deepEqual(ids(told('create', 'c1')), [], 'a conductor who made it for themselves is not told');
  assert.deepEqual(ids(told('start', 'c1')), ['p1']);
  assert.deepEqual(ids(told('submit', 'c1')), ['m1'], 'HSE managers of the project only: not another project, not inactive, not another organisation, not an organisation administrator');
  assert.deepEqual(ids(told('submit', 'm1')), []);
  assert.deepEqual(ids(told('complete', 'c1')), ['p1']);
  assert.deepEqual(ids(told('send_back', 'm1')), ['c1']);
  assert.deepEqual(ids(told('close', 'm1')), ['c1', 'p1']);
  assert.deepEqual(ids(told('close', 'c1')), ['p1']);
  assert.deepEqual(ids(told('cancel', 'm1')), ['c1', 'p1']);
  assert.deepEqual(ids(told('reopen', 'm1')), ['c1', 'p1']);
  assert.deepEqual(ids(told('add_note', 'p1')), ['c1']);
  // one person in two audiences is told once
  assert.deepEqual(ids(told('close', 'm1', { inspection: { creator_id: 'c1' } })), ['c1']);
  // a change of conductor: the new one and the one before, with different words
  const re = told('reassign', 'm1', { inspection: { conductor_id: 'c2' }, prev: 'c1', note: 'on leave this week' });
  assert.deepEqual(ids(re), ['c2', 'c1'].sort());
  assert.match(re.find(n => n.user_id === 'c2')!.message, /has a new conductor\. Reason: on leave this week/);
  assert.equal(re.find(n => n.user_id === 'c2')!.type, 'inspection_assigned', 'the new conductor is told something was assigned to them');
  assert.equal(re.find(n => n.user_id === 'c1')!.type, 'system', 'the one it was taken from is not');
  assert.match(re.find(n => n.user_id === 'c1')!.message, /was reassigned to another conductor\. Reason: on leave this week/);
  const same = told('reassign', 'm1', { inspection: { conductor_id: 'c1' }, prev: 'c1' });
  assert.deepEqual(ids(same), ['c1'], 'no previous conductor when it did not change');
  assert.match(same[0].message, /has a new conductor/, 'and the words are the new conductor\'s, not "reassigned to another conductor"');
  // every step is covered, and nobody outside the organisation or the project hears anything
  for (const step of Object.keys(M.NOTIFY)) for (const n of told(step, 'nobody')) assert.ok(n.org_id === 'org1' && n.user_id !== 'x1' && n.user_id !== 'm2' && n.user_id !== 'm3', `${step}: ${n.user_id}`);
});

test('who is told: the words, the type and the link', () => {
  const [n] = told('send_back', 'm1', { note: '  the photo is missing  ' });
  assert.equal(n.type, 'system');
  assert.equal(n.severity, 'warning');
  assert.equal(n.title, 'INS-2026-0007 · Inspection');
  assert.equal(n.message, 'INS-2026-0007 (Level 2 walk) was sent back to you. Reason: the photo is missing');
  assert.equal(n.link_page, 'inspections');
  assert.equal(n.link_id, 'ins1');
  assert.equal(told('create', 'p1')[0].type, 'inspection_assigned');
  assert.equal(told('create', 'p1')[0].message, 'INS-2026-0007 (Level 2 walk) was assigned to you.');
  assert.equal(told('close', 'm1')[0].message, 'INS-2026-0007 (Level 2 walk) was closed.', 'no reason on a step that does not need one');
  assert.equal(told('close', 'm1', { note: 'looks fine' })[0].message.includes('Reason'), false);
  assert.equal(told('close', 'm1')[0].severity, 'success');
  assert.equal(told('submit', 'c1')[0].severity, 'warning');
  assert.equal(told('submit', 'c1')[0].message, 'INS-2026-0007 (Level 2 walk) was submitted and is waiting for review.');
  assert.ok(told('send_back', 'm1', { note: 'x'.repeat(300) })[0].message.length < 260, 'a long reason is cut');
  assert.equal(told('start', 'c1', { inspection: { id: undefined } })[0].link_id, undefined);
  assert.equal(told('start', 'c1', { inspection: { title: undefined } })[0].message, 'INS-2026-0007 was started.');
  assert.equal(told('start', 'c1', { inspection: { kind: 'quick', number: 'CHK-2026-0001', title: undefined } })[0].title, 'CHK-2026-0001 · Quick check');
  assert.equal(told('start', 'c1', { inspection: { number: undefined, title: undefined } })[0].message, 'An inspection was started.');
  const many: NotifyUser[] = Array.from({ length: 40 }, (_, i) => ({ id: `mm${i}`, org_id: 'org1', role: 'HSE_MANAGER', project_ids: ['proj'] }));
  assert.equal(told('submit', 'c1', {}, many).length, 25, 'at most 25 people are told');
  for (const step of Object.keys(M.NOTIFY)) for (const x of told(step, 'nobody')) assert.ok((NOTIFICATION_TYPES as readonly string[]).includes(x.type), `${step}: a notification type the screen knows`);
});

// ─── the tables agree with each other ──────────────────────────────────────

test('model: the write-plan tables are complete and agree with the Actions module', () => {
  assert.deepEqual(Object.keys(M.NOTIFY).sort(), [...Object.keys(M.STEPS), 'create'].sort(), 'every step, and creation, says who is told');
  for (const who of Object.values(M.NOTIFY)) for (const a of who) assert.ok(a in M.AUDIENCE_LABEL, a);
  assert.deepEqual(Object.keys(M.ACTION_PRIORITY).sort(), [...M.RISKS].sort(), 'every risk has a priority');
  for (const p of Object.values(M.ACTION_PRIORITY)) assert.ok((PRIORITIES as readonly string[]).includes(p), `${p} is a priority the Actions module has`);
  for (const t of Object.values(M.ACTION_SOURCE)) assert.ok((SOURCE_TYPES as readonly string[]).includes(t), `${t} is an action source`);
  assert.ok((ACTION_KINDS as readonly string[]).includes(M.ACTION_KIND));
  assert.ok(M.ACTION_TITLE_MAX <= 200);
  assert.deepEqual([...M.ACTION_RAISERS].sort(), [...(ACTION_CREATE_ROLES as readonly string[])].sort(), 'who may raise an action is who the Actions module lets create one');
  const FIELDS = new Set<string>([...M.CREATE_KEYS, 'score', 'closure', 'submission']);
  for (const d of Object.values(M.STEPS)) for (const w of d.writes) assert.ok(FIELDS.has(w), `${d.id} writes ${w}, which is not a field of the record`);
  for (const f of M.SAVE_FIELDS) assert.ok((M.CREATE_KEYS as readonly string[]).includes(f), `${f} is a field of the record`);
  for (const k of M.CONTENT_KEYS) assert.ok((M.CREATE_KEYS as readonly string[]).includes(k), `${k} is a field of the record`);
  assert.equal(new Set(M.CREATE_KEYS).size, M.CREATE_KEYS.length, 'no field twice');
  // answers and findings are changed by saving, not by a step, and no step lets the checklist itself change
  for (const d of Object.values(M.STEPS)) assert.ok(!d.writes.includes('answers') && !d.writes.includes('items'), `${d.id} does not write the answers or the checklist`);
  assert.deepEqual([...M.SAVE_FIELDS], ['answers', 'findings']);
});

test("a worker's quick check: handing over raises nothing; the reviewer's close raises what has no action yet", () => {
  const answers = { ...allAnswers('pass'), i2: { value: 'fail' } };
  const d = doc({ kind: 'quick', number: 'CHK-2026-0001', conductor_id: 'w1', creator_id: 'w1', answers, findings: [finding()] });
  const handed = prepareTransition({ doc: d, step: 'hand_over', actor: actor('WORKER', 'w1'), now: NOW });
  assert.ok(handed.ok);
  assert.deepEqual([handed.to, handed.actions.length, handed.record?.field], ['submitted', 0, 'submission']);
  assert.ok((handed.patch.score as { failed: number }).failed === 1);
  const closed = prepareTransition({ doc: { ...d, status: 'submitted' }, step: 'review_close', actor: actor('SUPERVISOR', 's1'), now: NOW });
  assert.ok(closed.ok);
  assert.deepEqual([closed.to, closed.actions.map(f => f.id), closed.record?.field, 'score' in closed.patch], ['closed', ['f1'], 'closure', false]);
  const self = prepareTransition({ doc: { ...d, status: 'submitted' }, step: 'review_close', actor: actor('SUPERVISOR', 'w1'), now: NOW });
  assert.ok(!self.ok, 'nobody closes their own');
});

test("a worker's quick check: the project's reviewers hear of the hand-over, the administrators only when there is no other", () => {
  const u = (id: string, role: string, over: Partial<NotifyUser> = {}): NotifyUser => ({ id, role, org_id: 'org1', project_ids: ['proj'], ...over });
  const inspection = { id: 'q1', org_id: 'org1', project_id: 'proj', number: 'CHK-2026-0001', kind: 'quick', conductor_id: 'w1', creator_id: 'w1' };
  const to = (users: NotifyUser[], step: 'hand_over' | 'review_close' = 'hand_over', actorId = 'w1') =>
    planNotifications({ inspection, step, actorId, users }).map(n => n.user_id).sort();
  const admins = [u('adm', 'ADMIN'), u('oadm', 'ORG_ADMIN')];
  const people = [u('w1', 'WORKER'), u('w2', 'WORKER'), u('sup', 'SUPERVISOR'), u('hse', 'HSE_MANAGER'), u('far', 'SUPERVISOR', { project_ids: ['other'] }), u('gone', 'HSE_OFFICER', { status: 'inactive' })];
  assert.deepEqual(to([...people, ...admins]), ['hse', 'sup']);
  assert.deepEqual(to([u('w1', 'WORKER'), ...admins]), ['adm', 'oadm']);
  assert.deepEqual(to([...people, ...admins], 'review_close', 'sup'), ['w1']);
});
