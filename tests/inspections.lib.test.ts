// The decision layer of inspections, audits and quick checks: the model's table of truth, the actor rules checked
// against an independent statement of the same rules, the gates, the score, findings, overdue, numbers, what each
// person can do at each stage, and that the generated documentation is current.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as M from '../src/lib/inspections/model';
import {
  LEGACY_MESSAGE, availableSteps, checkActor, findingProblems, findingsNeedingActions, gatesFor, isIsoDate, isOverdue,
  itemsNeedingFindings, normalizeStage, prepareTransition, scoreInspection, unansweredItems, type InspectionDoc,
} from '../src/lib/inspections/engine';
// @ts-ignore (plain .mjs, no types)
import { buildInspectionsDoc } from '../scripts/inspections-docs-lib.mjs';

// ─── the rules of the house, stated again here in plain lists (not read from the model) ───────────────

const STAFF_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD'];
const REVIEWERS_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'CUSTOM_SITE_LEAD'];
const APPROVERS_LIST = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER'];
const OVERRIDERS_LIST = ['ADMIN', 'ORG_ADMIN'];
/** Every role the app has, a read-only client viewer, and a role an organisation could define itself. */
const ALL_ROLES = [...STAFF_LIST, 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
const KINDS = ['inspection', 'audit', 'quick'];
const STAGES = ['scheduled', 'in_progress', 'submitted', 'closed', 'cancelled'];

/** Which kinds each step exists for, and from which stages. */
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
const ACTOR_RULE: Record<string, string> = {
  start: 'conductor', submit: 'conductor', complete: 'conductor', send_back: 'reviewer', close: 'reviewer', hand_over: 'conductor', review_close: 'reviewer',
  reassign: 'any', cancel: 'any', reopen: 'any', add_note: 'any',
};
function oracleRoles(step: string, kind: string): string[] {
  switch (step) {
    case 'start': case 'submit': return REVIEWERS_LIST;
    case 'complete': case 'hand_over': return STAFF_LIST;
    case 'review_close': return REVIEWERS_LIST;
    case 'reassign': case 'cancel': return REVIEWERS_LIST;
    case 'send_back': case 'close': return kind === 'audit' ? APPROVERS_LIST : REVIEWERS_LIST;
    case 'reopen': return APPROVERS_LIST;
    case 'add_note': return STAFF_LIST;
  }
  throw new Error(`unknown step ${step}`);
}

// ─── fixtures ──────────────────────────────────────────────────────────────

const ITEMS = [
  { id: 'i1', text: 'Walkways are clear' },
  { id: 'i2', text: 'Guardrails are in place' },
  { id: 'i3', text: 'Fire extinguisher is tagged' },
];
const finding = (over: Record<string, any> = {}) => ({
  id: 'f1', item_id: 'i2', description: 'Guardrail missing on level 2', risk: 'High', owner_id: 'u-owner', due_date: '2026-12-20', ...over,
});
const doc = (over: Record<string, any> = {}): InspectionDoc => ({
  id: 'ins1', kind: 'inspection', status: 'in_progress', conductor_id: 'c1', items: ITEMS, answers: {}, findings: [], due_date: '2026-12-10', ...over,
});
const allAnswers = (value: string) => {
  const o: Record<string, { value: string }> = {};
  for (const i of ITEMS) o[i.id] = { value };
  return o;
};
const actor = (role: string, id = 'x9') => ({ id, name: 'Someone', role });
const idsOf = (list: Array<{ id: string }>) => list.map(x => x.id).sort();

// ─── the table ─────────────────────────────────────────────────────────────

test('table: every step is well formed', () => {
  for (const [key, d] of Object.entries(M.STEPS)) {
    assert.equal(d.id, key);
    assert.ok(d.label.length > 0);
    assert.ok(d.from.length > 0, `${key} has a from`);
    for (const s of d.from) assert.ok(STAGES.includes(s), `${key}: from ${s}`);
    assert.ok(d.to === 'SAME' || STAGES.includes(d.to), `${key}: to`);
    assert.ok(d.roles.length > 0, `${key} has roles`);
    for (const [k, r] of Object.entries(d.rolesByKind ?? {})) {
      assert.ok(KINDS.includes(k), `${key}: rolesByKind names a real kind (${k})`);
      for (const role of r as readonly string[]) assert.ok((d.roles as readonly string[]).includes(role), `${key}: ${k} role ${role} is inside roles`);
    }
    for (const k of [...(d.onlyKinds ?? []), ...(d.exceptKinds ?? [])]) assert.ok(KINDS.includes(k), `${key}: a real kind`);
    assert.ok(!(d.onlyKinds && d.exceptKinds), `${key}: onlyKinds and exceptKinds are not both set`);
    assert.ok(d.minNote === undefined || d.reason, `${key}: a minimum note length only for a step that needs a note`);
    for (const w of d.requiredWrites ?? []) assert.ok(d.writes.includes(w), `${key}: required write ${w} is one of its writes`);
    if (d.record) assert.ok(d.writes.includes(d.record), `${key}: it writes its record`);
  }
  assert.deepEqual(Object.keys(M.STEPS).sort(), Object.keys(APPLIES).sort(), 'the table has exactly the eleven steps');
  // the steps that need a written note are the ones that undo, stop, reassign or annotate
  assert.deepEqual(Object.values(M.STEPS).filter(d => d.reason).map(d => d.id).sort(), ['add_note', 'cancel', 'reassign', 'reopen', 'send_back']);
  // findings become actions when a reviewer's work is finished: theirs on submit or complete, a worker's when it is closed for them
  assert.deepEqual(Object.values(M.STEPS).filter(d => d.createsActions).map(d => d.id).sort(), ['complete', 'review_close', 'submit']);
  // only the steps that close or submit stamp a signed record
  assert.deepEqual(Object.values(M.STEPS).filter(d => d.record).map(d => `${d.id}:${d.record}`).sort(), ['close:closure', 'complete:closure', 'hand_over:submission', 'review_close:closure', 'submit:submission']);
});

test('table: each step exists for the kinds, and starts from the stages, the house rules say', () => {
  for (const [step, d] of Object.entries(M.STEPS)) {
    for (const kind of KINDS) assert.equal(M.stepAppliesToKind(d, kind as M.Kind), APPLIES[step].includes(kind), `${step} for ${kind}`);
    assert.deepEqual([...d.from].sort(), [...FROM[step]].sort(), `${step}: from`);
    assert.equal(d.actor, ACTOR_RULE[step], `${step}: who`);
  }
  assert.deepEqual(M.STEPS.start.to, 'in_progress');
  assert.deepEqual(M.STEPS.submit.to, 'submitted');
  assert.deepEqual(M.STEPS.complete.to, 'closed');
  assert.deepEqual(M.STEPS.close.to, 'closed');
  assert.deepEqual(M.STEPS.send_back.to, 'in_progress');
  assert.deepEqual(M.STEPS.reopen.to, 'in_progress');
  assert.deepEqual(M.STEPS.cancel.to, 'cancelled');
  assert.equal(M.STEPS.add_note.to, 'SAME');
  assert.equal(M.STEPS.hand_over.to, 'submitted');
  assert.equal(M.STEPS.review_close.to, 'closed');
  assert.equal(M.STEPS.reassign.to, 'SAME');
  assert.equal(M.targetStage(M.STEPS.add_note, 'submitted'), 'submitted');
  assert.equal(M.targetStage(M.STEPS.close, 'submitted'), 'closed');
});

test('table: every kind can go from creation to closed, no open stage is a dead end, and nothing leaves cancelled', () => {
  for (const kind of KINDS) {
    const edges: Array<[string, string]> = [];
    for (const d of Object.values(M.STEPS)) {
      if (!M.stepAppliesToKind(d, kind as M.Kind) || d.to === 'SAME') continue;
      for (const f of d.from) edges.push([f, d.to]);
    }
    const reach = (from: string): Set<string> => {
      const seen = new Set([from]);
      const stack = [from];
      while (stack.length) {
        const s = stack.pop() as string;
        for (const [a, b] of edges) if (a === s && !seen.has(b)) { seen.add(b); stack.push(b); }
      }
      return seen;
    };
    for (const created of M.CREATE_STAGES[kind as M.Kind]) {
      const r = reach(created);
      assert.ok(r.has('closed'), `${kind}: ${created} reaches closed`);
      for (const s of r) if (s !== 'closed' && s !== 'cancelled') assert.ok(reach(s).has('closed') && reach(s).has('cancelled'), `${kind}: ${s} can still be closed or cancelled`);
    }
  }
  for (const d of Object.values(M.STEPS)) assert.ok(!(d.from as readonly string[]).includes('cancelled'), `${d.id}: nothing leaves cancelled`);
  const fromClosed = (kind: string) => Object.values(M.STEPS).filter(d => M.stepAppliesToKind(d, kind as M.Kind) && (d.from as readonly string[]).includes('closed')).map(d => d.id).sort();
  assert.deepEqual(fromClosed('inspection'), ['add_note', 'reopen']);
  assert.deepEqual(fromClosed('audit'), ['add_note', 'reopen']);
  assert.deepEqual(fromClosed('quick'), ['add_note'], 'a quick check cannot be reopened');
});

test('table: the role lists are the ones the house rules name, and a client viewer is on none of them', () => {
  const same = (a: readonly string[], b: readonly string[], what: string) => assert.deepEqual([...a].sort(), [...b].sort(), what);
  same(M.CONDUCTORS.inspection, REVIEWERS_LIST, 'inspections are conducted by reviewers');
  same(M.CONDUCTORS.audit, REVIEWERS_LIST, 'audits are conducted by reviewers');
  same(M.CONDUCTORS.quick, STAFF_LIST, 'quick checks are run by any member of staff');
  same(M.CLOSERS.inspection, REVIEWERS_LIST, 'inspections are closed by reviewers');
  same(M.CLOSERS.audit, APPROVERS_LIST, 'audits are closed by approvers');
  same(M.CLOSERS.quick, REVIEWERS_LIST, "a worker's quick check with findings is closed by a reviewer");
  same(M.OVERRIDERS, OVERRIDERS_LIST, 'who may override');
  for (const d of Object.values(M.STEPS)) {
    assert.ok(!(d.roles as readonly string[]).includes('CLIENT_VIEWER'), `${d.id}: a client viewer does nothing`);
    for (const k of KINDS) assert.ok(!(M.rolesFor(d, k as M.Kind) as readonly string[]).includes('SAFETY_COORDINATOR'), `${d.id}: an organisation's own role is on no list`);
  }
  assert.equal(M.MIN_JUSTIFICATION_CHARS, 10);
  assert.equal(M.MIN_REASON_CHARS, 5);
});

// ─── who may do a step ─────────────────────────────────────────────────────

test('actor rules: every step x kind x role x relation x justification equals the house rules', () => {
  let checked = 0;
  for (const step of Object.keys(APPLIES)) {
    for (const kind of APPLIES[step]) {
      for (const role of ALL_ROLES) {
        for (const rel of ['conductor', 'other', 'nobody']) {
          for (const j of [undefined, 'too short', 'the conductor is on leave']) {
            const d = doc({ kind, status: 'x', conductor_id: rel === 'nobody' ? undefined : 'c1' });
            const got = checkActor(M.STEPS[step as M.StepId], d, actor(role, rel === 'conductor' ? 'c1' : 'x9'), j);
            let want: { ok: boolean; override?: boolean; overridable?: boolean };
            if (!oracleRoles(step, kind).includes(role)) want = { ok: false };
            else {
              const rule = ACTOR_RULE[step];
              const violated = rule === 'conductor' ? rel !== 'conductor' : rule === 'reviewer' ? rel === 'conductor' : false;
              if (!violated) want = { ok: true, override: false };
              else if (OVERRIDERS_LIST.includes(role)) want = j && j.trim().length >= 10 ? { ok: true, override: true } : { ok: false, overridable: true };
              else want = { ok: false };
            }
            const label = `${step}/${kind}/${role}/${rel}/${j ?? 'none'}`;
            assert.equal(got.ok, want.ok, label);
            if (want.ok) assert.equal((got as any).override, want.override, `${label}: override flag`);
            else assert.equal(!!(got as any).overridable, !!want.overridable, `${label}: overridable`);
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 22 * ALL_ROLES.length * 3 * 3, 'every (step, kind) pair x role x relation x justification');
});

test('actor rules: the reasons say what is wrong, and a missing id never counts as the conductor', () => {
  const close = M.STEPS.close;
  const own = checkActor(close, doc({ status: 'submitted' }), actor('SUPERVISOR', 'c1'));
  assert.equal(own.ok, false);
  assert.match((own as any).reason, /conducted this.*segregation/);
  const adminOwn = checkActor(close, doc({ status: 'submitted' }), actor('ADMIN', 'c1'));
  assert.equal(adminOwn.ok, false);
  assert.equal((adminOwn as any).overridable, true);
  assert.match((adminOwn as any).reason, /override this with a written justification/);
  const viewer = checkActor(close, doc({ status: 'submitted' }), actor('CLIENT_VIEWER'));
  assert.match((viewer as any).reason, /Your role \(CLIENT_VIEWER\) cannot close/);
  const noOne = checkActor(M.STEPS.start, doc({ status: 'scheduled', conductor_id: undefined }), actor('SUPERVISOR', 'x9'));
  assert.match((noOne as any).reason, /No conductor is assigned/);
  const other = checkActor(M.STEPS.submit, doc(), actor('SUPERVISOR', 'x9'));
  assert.match((other as any).reason, /Only the assigned conductor/);
  // an actor with no id is not "the conductor" of a record with no conductor
  assert.equal(checkActor(M.STEPS.submit, doc({ conductor_id: '' }), actor('SUPERVISOR', '')).ok, false);
  assert.equal(checkActor(M.STEPS.close, doc({ status: 'submitted', conductor_id: '' }), actor('SUPERVISOR', '')).ok, true);
});

// ─── gates ─────────────────────────────────────────────────────────────────

test('gates: start needs a checklist and a conductor', () => {
  const none = gatesFor('start', doc({ status: 'scheduled', items: [], conductor_id: undefined }));
  assert.deepEqual(none.map(g => [g.id, g.ok]), [['template', false], ['conductor', false]]);
  assert.equal(none[0].reason, 'The checklist has no items.');
  assert.equal(none[1].reason, 'Nobody is assigned to conduct it.');
  assert.deepEqual(gatesFor('start', doc({ status: 'scheduled' })).map(g => g.ok), [true, true]);
});

test('gates: submit and complete need every item answered, a finding for each failed or partial one, and complete findings', () => {
  for (const step of ['submit', 'complete'] as const) {
    const ids = (d: InspectionDoc) => gatesFor(step, d).filter(g => !g.ok).map(g => g.id);
    assert.deepEqual(gatesFor(step, doc()).map(g => g.id), ['answered', 'findings', 'findings_complete', 'raise_actions'], `${step}: the gates`);
    // a blank checklist: nothing answered
    const blank = gatesFor(step, doc()).find(g => g.id === 'answered');
    assert.equal(blank?.reason, '3 of 3 items are not answered.');
    assert.deepEqual(ids(doc()), ['answered']);
    // one item unanswered
    assert.equal(gatesFor(step, doc({ answers: { i1: { value: 'pass' }, i2: { value: 'pass' } } })).find(g => g.id === 'answered')?.reason, '1 of 3 items is not answered.');
    // everything passes: nothing stops it
    assert.deepEqual(ids(doc({ answers: allAnswers('pass') })), []);
    // not applicable needs no finding
    assert.deepEqual(ids(doc({ answers: allAnswers('na') })), []);
    // a failed item with no finding
    const failed = doc({ answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } } });
    assert.deepEqual(ids(failed), ['findings']);
    assert.equal(gatesFor(step, failed).find(g => g.id === 'findings')?.reason, '1 failed or partial item has no finding.');
    // a partial item needs one too
    assert.deepEqual(ids(doc({ answers: { i1: { value: 'partial' }, i2: { value: 'pass' }, i3: { value: 'pass' } } })), ['findings']);
    // with a complete finding it can go
    assert.deepEqual(ids({ ...failed, findings: [finding()] }), []);
    // an incomplete finding stops it, whichever part is missing
    for (const bad of [{ description: 'no' }, { risk: 'Urgent' }, { owner_id: '' }, { due_date: '2026-02-30' }, { item_id: 'nope' }]) {
      const d = { ...failed, findings: [finding(bad)] };
      const failedGates = ids(d);
      assert.ok(failedGates.includes('findings_complete'), `${step}: ${JSON.stringify(bad)} makes the finding incomplete`);
      assert.equal(gatesFor(step, d).find(g => g.id === 'findings_complete')?.reason, '1 finding is incomplete.');
    }
    // an answer that is not one of the four counts as unanswered
    assert.deepEqual(ids(doc({ answers: { i1: { value: 'maybe' }, i2: { value: 'pass' }, i3: { value: 'pass' } } })), ['answered']);
    // no gate can be passed by a justification
    for (const g of gatesFor(step, doc())) assert.equal(g.overridable, false);
  }
  for (const step of ['send_back', 'close', 'cancel', 'reopen', 'add_note', 'reassign'] as const) assert.deepEqual(gatesFor(step, doc()), [], `${step} has no gates`);
});

test('gates: the table of gates names every gate and every gate is evaluated', () => {
  for (const [step, ids] of Object.entries(M.STEP_GATES)) {
    assert.deepEqual(gatesFor(step as M.StepId, doc()).map(g => g.id), [...(ids as readonly string[])]);
    for (const id of ids as readonly string[]) assert.ok((M.GATES as Record<string, string>)[id], `${id} has a label`);
  }
  assert.deepEqual(Object.keys(M.GATES).sort(), ['answered', 'conductor', 'findings', 'findings_complete', 'needs_review', 'raise_actions', 'template']);
});

test('gates: a worker cannot complete a quick check that has findings, because only reviewers may raise actions', () => {
  const quick = (findings: any[], answers: any = allAnswers('pass')) => doc({ kind: 'quick', number: 'CHK-2026-0001', conductor_id: 'w1', answers, findings });
  const withFinding = quick([finding({ item_id: 'i2' })], { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } });
  const raise = (d: InspectionDoc, who?: any) => gatesFor('complete', d, who).find(g => g.id === 'raise_actions') as any;
  assert.equal(raise(withFinding, actor('WORKER', 'w1')).ok, false);
  assert.match(raise(withFinding, actor('WORKER', 'w1')).reason, /your role cannot raise: send it to a reviewer/);
  assert.equal(raise(withFinding, actor('SUPERVISOR', 'w1')).ok, true, 'a reviewer can');
  assert.equal(raise(withFinding).ok, true, 'with nobody to judge, the gate has nothing to say');
  assert.equal(raise(quick([]), actor('WORKER', 'w1')).ok, true, 'nothing to report, nothing to raise');
  for (const role of ALL_ROLES) assert.equal(raise(withFinding, actor(role)).ok, REVIEWERS_LIST.includes(role), `${role}`);
  // the step itself and the buttons agree
  const done = (who: any) => prepareTransition({ doc: withFinding, step: 'complete', actor: who, now: 0 });
  assert.equal(done(actor('WORKER', 'w1')).ok, false);
  assert.match((done(actor('WORKER', 'w1')) as any).reason, /send it to a reviewer/);
  // one way forward: the worker is offered the hand-over instead of Complete; a reviewer's own check the other way round
  const forward = (who: any) => availableSteps(withFinding, who).filter(o => o.id === 'complete' || o.id === 'hand_over');
  assert.deepEqual(forward(actor('WORKER', 'w1')).map(o => [o.id, o.enabled]), [['hand_over', true]]);
  assert.deepEqual(forward(actor('SUPERVISOR', 'w1')).map(o => [o.id, o.enabled]), [['complete', true]]);
  assert.deepEqual(availableSteps(quick([]), actor('WORKER', 'w1')).filter(o => o.id === 'complete' || o.id === 'hand_over').map(o => o.id), ['complete']);
  // a worker's quick check with nothing to report goes through; so does a supervisor's with findings
  assert.equal(prepareTransition({ doc: quick([]), step: 'complete', actor: actor('WORKER', 'w1'), now: 0 }).ok, true);
  assert.equal(prepareTransition({ doc: withFinding, step: 'complete', actor: actor('SUPERVISOR', 'w1'), now: 0 }).ok, true);
  // inspections and audits are conducted by reviewers, who can always raise
  for (const kind of ['inspection', 'audit']) {
    const d = doc({ kind, number: 'INS-2026-0001', answers: { i1: { value: 'pass' }, i2: { value: 'fail' }, i3: { value: 'pass' } }, findings: [finding({ item_id: 'i2' })] });
    assert.equal(prepareTransition({ doc: d, step: 'submit', actor: actor('SUPERVISOR', 'c1'), now: 0 }).ok, true, kind);
  }
});

// ─── answers, findings ─────────────────────────────────────────────────────

test('answers: unanswered items, items that need a finding, findings that still need an action', () => {
  assert.deepEqual(unansweredItems(doc()), ['i1', 'i2', 'i3']);
  assert.deepEqual(unansweredItems(doc({ answers: { i1: { value: 'pass' }, i3: { value: 'na' } } })), ['i2']);
  assert.deepEqual(unansweredItems(doc({ answers: allAnswers('fail') })), []);
  assert.deepEqual(unansweredItems({ status: 'in_progress' }), [], 'no checklist, nothing unanswered');
  const d = doc({ answers: { i1: { value: 'fail' }, i2: { value: 'partial' }, i3: { value: 'na' } }, findings: [finding({ item_id: 'i1' })] });
  assert.deepEqual(itemsNeedingFindings(d), ['i2']);
  assert.deepEqual(findingsNeedingActions(doc({ findings: [finding(), finding({ id: 'f2', action_id: 'a1' })] })).map(f => f.id), ['f1']);
  assert.deepEqual(findingsNeedingActions(doc()), []);
});

test('findings: what makes one complete', () => {
  const ids = ITEMS.map(i => i.id);
  assert.deepEqual(findingProblems(finding(), ids), []);
  assert.deepEqual(findingProblems(finding({ item_id: undefined }), ids), [], 'a general observation has no item');
  assert.deepEqual(findingProblems(finding({ evidence: [{ url: 'https://files.example/a.jpg', name: 'a.jpg' }] }), ids), []);
  const cases: Array<[Record<string, any>, RegExp]> = [
    [{ description: '' }, /description needs at least 5/],
    [{ description: '  hi  ' }, /description needs at least 5/],
    [{ risk: 'Severe' }, /risk must be one of Low, Medium, High, Critical/],
    [{ risk: undefined }, /risk must be/],
    [{ owner_id: '   ' }, /Nobody is responsible/],
    [{ due_date: '' }, /due date must be a real date/],
    [{ due_date: '20-12-2026' }, /due date must be a real date/],
    [{ due_date: '2026-13-01' }, /due date must be a real date/],
    [{ item_id: 'i9' }, /not in this checklist/],
    [{ evidence: [{ url: 'http://files.example/a.jpg' }] }, /https link/],
    [{ evidence: [{ url: 'unsplash.com/photo' }] }, /https link/],
    [{ evidence: [{ url: 42 }] }, /https link/],
    [{ evidence: Array.from({ length: 21 }, () => ({ url: 'https://files.example/a.jpg' })) }, /At most 20/],
  ];
  for (const [bad, re] of cases) assert.ok(findingProblems(finding(bad), ids).some(p => re.test(p)), `${JSON.stringify(bad).slice(0, 60)} -> ${re}`);
  // every problem is reported, not only the first
  assert.equal(findingProblems(finding({ description: '', risk: 'x', owner_id: '', due_date: 'x' }), ids).length, 4);
});

// ─── the score ─────────────────────────────────────────────────────────────

test('score: a blank checklist is not scored (it used to score 100%)', () => {
  const s = scoreInspection(ITEMS, {});
  assert.equal(s.percent, null);
  assert.equal(s.unanswered, 3);
  assert.equal(s.scored, 0);
  assert.equal(scoreInspection(ITEMS, undefined).percent, null);
});

test('score: worked examples', () => {
  const sc = (a: Record<string, string>) => {
    const o: Record<string, { value: string }> = {};
    for (const k of Object.keys(a)) o[k] = { value: a[k] };
    return scoreInspection(ITEMS, o);
  };
  assert.equal(sc({ i1: 'pass', i2: 'pass', i3: 'pass' }).percent, 100);
  assert.equal(sc({ i1: 'pass', i2: 'pass', i3: 'fail' }).percent, 66.7);
  assert.equal(sc({ i1: 'pass', i2: 'partial', i3: 'na' }).percent, 75);
  assert.equal(sc({ i1: 'fail', i2: 'fail', i3: 'fail' }).percent, 0, 'everything failed is 0%, not "not available"');
  assert.equal(sc({ i1: 'na', i2: 'na', i3: 'na' }).percent, null, 'nothing to score');
  assert.equal(sc({ i1: 'pass', i2: 'pass' }).percent, null, 'one item unanswered: no score, however well the others went');
  assert.equal(sc({ i1: 'pass', i2: 'maybe', i3: 'pass' }).percent, null, 'an answer that is not one of the four is unanswered');
  assert.equal(sc({ i1: 'partial', i2: 'na', i3: 'na' }).percent, 50);
  const s = sc({ i1: 'pass', i2: 'partial', i3: 'fail' });
  assert.deepEqual([s.passed, s.partial, s.failed, s.na, s.scored, s.earned], [1, 1, 1, 0, 3, 1.5]);
  assert.equal(s.percent, 50);
  assert.equal(scoreInspection([], {}).percent, null, 'an empty checklist has no score');
  const seven = Array.from({ length: 7 }, (_, i) => ({ id: `x${i}` }));
  const ans: Record<string, { value: string }> = {};
  seven.forEach((it, i) => { ans[it.id] = { value: i < 5 ? 'pass' : 'fail' }; });
  assert.equal(scoreInspection(seven, ans).percent, 71.4, 'one decimal place');
});

test('score: all 125 combinations of three items agree with an independent calculation', () => {
  const values = ['pass', 'fail', 'partial', 'na', undefined];
  let n = 0;
  for (const a of values) for (const b of values) for (const c of values) {
    const answers: Record<string, { value: string }> = {};
    [a, b, c].forEach((v, i) => { if (v) answers[`i${i + 1}`] = { value: v }; });
    const got = scoreInspection(ITEMS, answers);
    const list = [a, b, c];
    const unanswered = list.filter(v => v === undefined).length;
    const counted = list.filter(v => v === 'pass' || v === 'fail' || v === 'partial').length;
    const twice = list.reduce((sum: number, v) => sum + (v === 'pass' ? 2 : v === 'partial' ? 1 : 0), 0);
    const want = unanswered > 0 || counted === 0 ? null : Math.round((twice / (2 * counted)) * 1000) / 10;
    assert.equal(got.percent, want, JSON.stringify(list));
    assert.equal(got.unanswered, unanswered);
    assert.equal(got.scored, counted);
    if (got.percent !== null) assert.ok(got.percent >= 0 && got.percent <= 100);
    n++;
  }
  assert.equal(n, 125);
});

// ─── dates and overdue ─────────────────────────────────────────────────────

test('dates: only a real calendar day is a date', () => {
  for (const ok of ['2026-12-05', '2024-02-29', '2000-01-01']) assert.equal(isIsoDate(ok), true, ok);
  for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-12-32', '26-12-05', '2026/12/05', '2026-12-05T10:00:00Z', '', ' 2026-12-05', null, undefined, 20261205]) {
    assert.equal(isIsoDate(bad), false, String(bad));
  }
});

test('overdue: still to do and due before today, worked out from the two dates alone', () => {
  const due = (status: string, due_date: any) => doc({ status, due_date });
  assert.equal(isOverdue(due('scheduled', '2026-12-04'), '2026-12-05'), true);
  assert.equal(isOverdue(due('in_progress', '2026-12-04'), '2026-12-05'), true);
  assert.equal(isOverdue(due('scheduled', '2026-12-05'), '2026-12-05'), false, 'due today is not overdue yet');
  assert.equal(isOverdue(due('scheduled', '2026-12-06'), '2026-12-05'), false);
  for (const s of ['submitted', 'closed', 'cancelled']) assert.equal(isOverdue(due(s, '2020-01-01'), '2026-12-05'), false, `${s} is never overdue`);
  assert.equal(isOverdue(due('Ongoing', '2020-01-01'), '2026-12-05'), false, 'a legacy status is not judged');
  assert.equal(isOverdue(due('scheduled', undefined), '2026-12-05'), false, 'no due date');
  assert.equal(isOverdue(due('scheduled', '2026-02-30'), '2026-12-05'), false, 'an impossible due date');
  assert.equal(isOverdue(due('scheduled', '2020-01-01'), 'not a date'), false, 'an impossible today');
  assert.equal(isOverdue(due('scheduled', '2025-12-31'), '2026-01-01'), true, 'across a year end');
});

// ─── numbers ───────────────────────────────────────────────────────────────

test('numbers: one prefix and one counter per kind, and they round-trip', () => {
  assert.equal(M.formatNumber('inspection', 2026, 7), 'INS-2026-0007');
  assert.equal(M.formatNumber('audit', 2026, 12), 'AUD-2026-0012');
  assert.equal(M.formatNumber('quick', 2026, 1), 'CHK-2026-0001');
  assert.equal(M.formatNumber('inspection', 2026, 12345), 'INS-2026-12345', 'a fifth digit is kept, not cut');
  for (const k of M.KINDS) for (const n of [1, 9, 10, 1234, 99999]) {
    assert.deepEqual(M.parseNumber(M.formatNumber(k, 2027, n)), { kind: k, year: 2027, n });
  }
  assert.deepEqual(M.parseNumber(' ins-2026-0007 '), { kind: 'inspection', year: 2026, n: 7 });
  for (const bad of ['', 'INS-26-0007', 'INS-2026-007', 'INC-2026-0007', 'PTW-2026-0007', 'ACT-2026-0007', 'INS2026-0007', 'INS-2026-0007-1']) assert.equal(M.parseNumber(bad), null, bad);
  assert.equal(M.counterDocId('inspection', 'org_1', 2026), 'ins_org_1_2026');
  assert.equal(M.counterDocId('audit', 'org_1', 2026), 'aud_org_1_2026');
  assert.equal(M.counterDocId('quick', 'org_1', 2026), 'chk_org_1_2026');
  assert.equal(new Set(M.KINDS.map(k => M.NUMBER_PREFIX[k])).size, 3, 'prefixes differ');
  assert.equal(new Set(M.KINDS.map(k => M.COUNTER_KIND[k])).size, 3, 'counters differ');
  for (const k of M.KINDS) assert.ok(!['ptw', 'act', 'inc'].includes(M.COUNTER_KIND[k]), 'no clash with the counters already in use');
});

// ─── what a person can do now ──────────────────────────────────────────────

test('what a person can do: every stage x kind x role lists exactly the steps the house rules give them', () => {
  let checked = 0;
  for (const stage of STAGES) for (const kind of KINDS) for (const role of ALL_ROLES) {
    const got = idsOf(availableSteps(doc({ kind, status: stage }), actor(role)));
    // a record with no findings has nothing to hand over
    const want = Object.keys(APPLIES).filter(s => s !== 'hand_over' && APPLIES[s].includes(kind) && FROM[s].includes(stage) && oracleRoles(s, kind).includes(role)).sort();
    assert.deepEqual(got, want, `${stage}/${kind}/${role}`);
    checked++;
  }
  assert.equal(checked, STAGES.length * KINDS.length * ALL_ROLES.length);
});

test('what a person can do: the conductor, the reviewer, the administrator, the worker', () => {
  const step = (opts: any[], id: string) => opts.find(o => o.id === id);
  // the conductor with everything answered can submit; with nothing answered the button is off and says why
  const ready = availableSteps(doc({ answers: allAnswers('pass') }), actor('SUPERVISOR', 'c1'));
  assert.deepEqual(idsOf(ready), ['add_note', 'cancel', 'reassign', 'submit']);
  assert.equal(step(ready, 'submit').enabled, true);
  const blank = availableSteps(doc(), actor('SUPERVISOR', 'c1'));
  assert.equal(step(blank, 'submit').enabled, false);
  assert.equal(step(blank, 'submit').reason, '3 of 3 items are not answered.');
  assert.equal(step(blank, 'cancel').enabled, true);
  // someone who is not the conductor cannot submit
  const stranger = availableSteps(doc({ answers: allAnswers('pass') }), actor('SUPERVISOR', 'x9'));
  assert.equal(step(stranger, 'submit').enabled, false);
  assert.match(step(stranger, 'submit').reason, /Only the assigned conductor/);
  // a submitted inspection: another reviewer closes it; the conductor cannot, the administrator who conducted it can with a justification
  const submitted = doc({ status: 'submitted', answers: allAnswers('pass') });
  const reviewer = availableSteps(submitted, actor('HSE_OFFICER', 'r1'));
  assert.deepEqual(idsOf(reviewer), ['add_note', 'cancel', 'close', 'send_back']);
  assert.equal(step(reviewer, 'close').enabled, true);
  assert.equal(step(reviewer, 'send_back').needsNote, true);
  const own = availableSteps(submitted, actor('SUPERVISOR', 'c1'));
  assert.equal(step(own, 'close').enabled, false);
  assert.match(step(own, 'close').reason, /segregation/);
  const admin = availableSteps(submitted, actor('ADMIN', 'c1'));
  assert.equal(step(admin, 'close').enabled, true);
  assert.equal(step(admin, 'close').needsJustification, true);
  // an audit is closed only by an approver
  const audit = doc({ kind: 'audit', status: 'submitted', answers: allAnswers('pass') });
  assert.deepEqual(idsOf(availableSteps(audit, actor('HSE_OFFICER', 'r1'))), ['add_note', 'cancel']);
  assert.deepEqual(idsOf(availableSteps(audit, actor('HSE_MANAGER', 'r1'))), ['add_note', 'cancel', 'close', 'send_back']);
  // a worker on an inspection can only add a note; on a quick check the worker completes it
  assert.deepEqual(idsOf(availableSteps(doc(), actor('WORKER', 'c1'))), ['add_note']);
  const quick = doc({ kind: 'quick', answers: allAnswers('pass'), conductor_id: 'w1' });
  assert.deepEqual(idsOf(availableSteps(quick, actor('WORKER', 'w1'))), ['add_note', 'complete']);
  assert.equal(step(availableSteps(quick, actor('WORKER', 'w1')), 'complete').enabled, true);
  // a client viewer can do nothing, whatever the stage
  for (const stage of STAGES) assert.deepEqual(availableSteps(doc({ status: stage }), actor('CLIENT_VIEWER')), []);
  // a cancelled record offers nothing to anyone
  for (const role of ALL_ROLES) assert.deepEqual(availableSteps(doc({ status: 'cancelled' }), actor(role)), []);
  // scheduled: starting needs a checklist and a conductor
  const scheduled = (over: any) => availableSteps(doc({ status: 'scheduled', ...over }), actor('INSPECTOR', 'c1'));
  assert.equal(step(scheduled({}), 'start').enabled, true);
  assert.equal(step(scheduled({ items: [] }), 'start').enabled, false);
  assert.equal(step(scheduled({ items: [] }), 'start').reason, 'The checklist has no items.');
  // a legacy status is not judged: the screen shows LEGACY_MESSAGE instead of buttons
  assert.deepEqual(availableSteps(doc({ status: 'Ongoing' }), actor('ADMIN')), []);
  assert.ok(LEGACY_MESSAGE.length > 20);
});

test('kinds and stages: defaults and what counts', () => {
  assert.equal(M.kindOf({}), 'inspection', 'a record made before kinds existed is an inspection');
  assert.equal(M.kindOf({ kind: 'audit' }), 'audit');
  assert.equal(M.kindOf({ kind: 'weird' }), 'inspection');
  assert.equal(M.kindOf(null), 'inspection');
  assert.equal(normalizeStage('closed'), 'closed');
  for (const legacy of ['Closed', 'Ongoing', 'In Progress', '', undefined, null, 7]) assert.equal(normalizeStage(legacy), null, String(legacy));
  assert.equal(M.countsInStatistics({ status: 'cancelled' }), false);
  for (const s of ['scheduled', 'in_progress', 'submitted', 'closed']) assert.equal(M.countsInStatistics({ status: s }), true, s);
  assert.deepEqual([...M.CREATE_STAGES.quick], ['in_progress'], 'a quick check starts when it is made');
  assert.deepEqual([...M.ANSWERABLE_STAGES], ['in_progress'], 'answers change only while the conductor is working');
  assert.deepEqual([...M.TO_DO_STAGES].sort(), ['in_progress', 'scheduled']);
  assert.deepEqual([...M.TERMINAL_STAGES].sort(), ['cancelled', 'closed']);
  for (const k of M.KINDS) assert.ok(M.KIND_LABEL[k] && M.KIND_HELP[k]);
  for (const s of M.STAGES) assert.ok(M.STAGE_LABEL[s] && M.STAGE_HELP[s]);
});

// ─── the code stays free of the app, and the documentation is current ──────

test('the model, the engine, the write plans and the notifier import nothing from the app', () => {
  const allowed: Record<string, string[]> = {
    'src/lib/inspections/model.ts': ['../shared/roles'],
    'src/lib/inspections/engine.ts': ['./model'],
    'src/lib/inspections/writes.ts': ['../actions/writes', '../actions/engine', '../shared/writes', './model', './engine'],
    'src/lib/inspections/notify.ts': ['./model', '../shared/notifications'],
  };
  for (const [file, ok] of Object.entries(allowed)) {
    const src = readFileSync(resolve(process.cwd(), file), 'utf8');
    const re = /from '([^']+)'/g;
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = re.exec(src))) { assert.ok(ok.includes(m[1]), `${file} imports ${m[1]}`); n++; }
    assert.ok(n > 0);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!/\b(firebase|react|window|document|Date\.now|new Date\(\))\b/.test(code), `${file} touches the browser, Firebase or the clock`);
  }
});

test('docs: docs/INSPECTIONS_SYSTEM.md is what the model generates', () => {
  const want = buildInspectionsDoc(M) + '\n';
  const have = readFileSync(resolve(process.cwd(), 'docs/INSPECTIONS_SYSTEM.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(have, want, 'docs/INSPECTIONS_SYSTEM.md is out of date: run npm run gen:docs');
  for (const d of Object.values(M.STEPS)) assert.ok(want.includes(`| ${d.label} |`), `${d.label} is documented`);
  for (const s of M.STAGES) assert.ok(want.includes(`(\`${s}\`)`), `${s} is documented`);
  for (const k of M.KINDS) assert.ok(want.includes(`(\`${k}\`)`), `${k} is documented`);
  for (const g of Object.values(M.GATES)) assert.ok(want.includes(g), `gate "${g}" is documented`);
  assert.ok(want.includes('## Defaults to confirm'));
  assert.ok(want.includes('## Not built yet'));
  assert.ok(!/\bTBD\b|\bTODO\b/.test(want));
});
