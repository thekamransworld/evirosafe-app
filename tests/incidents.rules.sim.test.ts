// The generated INCIDENTS rules, run through the in-repo Firestore rules interpreter: against the ENGINE (every
// combination), against the writes the app really makes, and against forged writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Ts, World } from './helpers/rulesSim';
import { mk, rules } from './helpers/ptwFixtures';
import {
  ALL_ROLES, P, T0, H, MIN, DAY, SUMMARY, TRIAGE, actor, content, createReport, newWorld, reportInStage, resolver, stepReport,
  type Clock, type Person,
} from './helpers/incidentFixtures';
import { STEPS, STAGES, APPROVERS, OVERRIDERS, PRIVATE_DETAIL_KEYS, MAX, stepAppliesToType, type Stage, type StepId } from '../src/lib/incidents/model';
import { checkActor } from '../src/lib/incidents/engine';
import { buildNewReport } from '../src/lib/incidents/writes';
import { resolveSentinels } from '../src/lib/shared/writes';

const ok = (r: any, what = '') => assert.ok(r && r.ok === true, `${what}: ${r && r.ok === false ? r.why : 'not committed'}`);
const refused = (r: any, what = '') => assert.ok(r && r.ok === false, `${what}: expected the database to refuse this`);
const STEP_IDS = Object.keys(STEPS) as StepId[];

// ─── the step table equals the engine, for every combination ──────────────

test('the step table in the rules equals the engine: every stage x step x role x relationship x type x override flag', () => {
  const NOTE = 'a proper written note that is long enough';
  const JUST = 'written justification text';
  const rels = ['reporter', 'investigator', 'recorder', 'other'] as const;
  const w = new World(rules.functions, rules.matches);
  for (const role of ALL_ROLES) for (const rel of rels) w.pointer(`uid-${rel}-${role}`, { docId: rel, org_id: 'org1', role, project_ids: ['proj'] });
  const pointers = { ...w.docs };
  const mismatches: string[] = [];
  let checked = 0;

  for (const type of ['Near Miss', 'Positive Observation']) {
    for (const stage of STAGES) {
      const doc: Record<string, any> = {
        org_id: 'org1', project_id: 'proj', number: 'INC-2026-0001', report_year: 2026, type, status: stage,
        reporter_id: 'reporter', creator_id: 'reporter', investigator_id: 'investigator', description: 'x', occurred_at: '2026-11-10T08:30',
        location: { text: 'x' }, details: {}, capa: [], acknowledgements: [{ user_id: 'old', acknowledged_at: 'x' }],
        triage: { by: 'rev', at: new Ts(T0), classification: 'Moderate', actual_severity: 2, potential_severity: 3, rca_required: false },
        investigation: { by: 'recorder', at: new Ts(T0), summary: NOTE },
        history: [{ action: 'create', from: 'submitted', stage: 'submitted', user_id: 'reporter', user_name: 'n', role: 'WORKER', timestamp: 'x' }],
        stage_times: { submitted: new Ts(T0) }, last_transition_at: new Ts(T0), updated_at: new Ts(T0),
      };
      for (const stepId of STEP_IDS) {
        const def = STEPS[stepId];
        const to: Stage = def.to === 'SAME' ? stage : def.to;
        for (const role of ALL_ROLES) for (const rel of rels) for (const flag of [false, true]) {
          const me = { id: rel, name: 'n', role };
          const applies = def.from.includes(stage) && stepAppliesToType(def, type);
          const plain = checkActor(def, doc as any, me);
          const withJust = checkActor(def, doc as any, me, JUST);
          const expected = flag
            ? applies && (APPROVERS as readonly string[]).includes(role) && withJust.ok === true
            : applies && plain.ok === true;
          const entry: Record<string, any> = {
            action: stepId, from: stage, stage: to, user_id: rel, user_name: 'n', role, timestamp: 'x',
            ...(def.reason || stepId === 'complete_investigation' ? { note: NOTE } : {}),
            ...(flag ? { override: true, justification: JUST } : {}),
            ...(stepId === 'reassign_investigator' ? { changes: { investigator_id: { from: 'investigator', to: 'inv-new' } } } : {}),
          };
          const after: Record<string, any> = {
            ...doc, history: [...doc.history, entry], status: to, last_transition_at: new Ts(T0 + H), updated_at: new Ts(T0 + H),
            stage_times: to === stage ? doc.stage_times : { ...doc.stage_times, [to]: new Ts(T0 + H) },
          };
          if (stepId === 'assign_investigation') {
            after.triage = { by: rel, at: new Ts(T0 + H), classification: 'Moderate', actual_severity: 2, potential_severity: 3, rca_required: false };
            after.classification = 'Moderate'; after.investigator_id = 'inv-new';
          }
          if (stepId === 'reassign_investigator') after.investigator_id = 'inv-new';
          if (stepId === 'complete_investigation') after.investigation = { by: rel, at: new Ts(T0 + H), summary: NOTE };
          if (stepId === 'close' || stepId === 'file_record') after.closure = { by: rel, at: new Ts(T0 + H), note: NOTE };
          if (stepId === 'acknowledge') after.acknowledgements = [...doc.acknowledgements, { user_id: rel, acknowledged_at: 'x' }];
          w.docs = { ...pointers, '/reports/a': doc };
          const rule = w.commit(`uid-${rel}-${role}`, [{ kind: 'update', path: '/reports/a', data: after }], T0 + H).ok === true;
          checked++;
          if (rule !== expected && mismatches.length < 8) mismatches.push(`type=${type} stage=${stage} step=${stepId} role=${role} as ${rel} flag=${flag}: rules=${rule} engine=${expected}`);
        }
      }
    }
  }
  assert.equal(checked, 2 * STAGES.length * STEP_IDS.length * ALL_ROLES.length * 4 * 2);
  assert.deepEqual(mismatches, [], `rules and engine disagree:\n${mismatches.join('\n')}`);
});

// ─── the happy path ───────────────────────────────────────────────────────

test('a report travels the whole route and every write the app makes is accepted', () => {
  const w = newWorld();
  const clk: Clock = { now: T0 };
  const c = createReport(w, P.worker, clk);
  ok(c.commit, 'create');
  const id = c.id;
  assert.equal(w.docs[`/reports/${id}`].number, 'INC-2026-0001');
  assert.equal(w.docs[`/reports/${id}`].status, 'submitted');
  assert.equal(w.docs[c.counterPath].value, 1);
  let maxAccess = w.lastStats.accessCalls, maxEvals = w.lastStats.evals;
  const go = (who: Person, step: StepId, o: Parameters<typeof stepReport>[5] = {}) => {
    clk.now += 10 * MIN;
    const r = stepReport(w, who, id, step, clk, o);
    assert.ok(r.commit, `${step}: the engine refused: ${(r.engine as any).reason}`);
    ok(r.commit, step);
    maxAccess = Math.max(maxAccess, w.lastStats.accessCalls); maxEvals = Math.max(maxEvals, w.lastStats.evals);
  };
  go(P.creator, 'acknowledge', { note: '' });
  go(P.reviewer, 'start_review');
  go(P.reviewer, 'add_note', { note: 'Called the contractor for the board certificate' });
  go(P.reviewer, 'assign_investigation', { fields: TRIAGE });
  go(P.creator, 'complete_investigation', { note: SUMMARY, fields: { root_cause: 'Process Deficiency' } });
  go(P.approver, 'send_back_investigation', { note: 'Interview the carrier before closing' });
  go(P.approver, 'reassign_investigator' as StepId, { note: 'Investigator is on leave', fields: { investigator_id: 'rev' } }) ;
  const doc0 = w.docs[`/reports/${id}`];
  assert.equal(doc0.status, 'investigation');
  assert.equal(doc0.investigator_id, 'rev');
  go(P.reviewer, 'complete_investigation', { note: SUMMARY + ' Carrier interviewed.' });
  go(P.approver, 'close', { note: 'Seen and agreed: closed' });
  go(P.approver, 'reopen', { note: 'New information from the client' });
  go(P.approver, 'cancel' as StepId, { note: 'Duplicate of another report' });
  const doc = w.docs[`/reports/${id}`];
  assert.equal(doc.status, 'cancelled');
  assert.equal(doc.triage.classification, 'Moderate');
  assert.equal(doc.classification, 'Moderate');
  assert.equal(doc.root_cause, 'Process Deficiency');
  assert.ok(doc.last_transition_at instanceof Ts && doc.closure.at instanceof Ts && doc.triage.at instanceof Ts);
  assert.equal(doc.history[0].action, 'create');
  assert.equal(doc.acknowledgements.length, 1);
  // a second report takes the next number
  const c2 = createReport(w, P.creator, clk);
  ok(c2.commit, 'second create');
  assert.equal(w.docs[`/reports/${c2.id}`].number, 'INC-2026-0002');
  assert.ok(maxAccess <= 20, `document lookups per batch: ${maxAccess}`);
  assert.ok(maxEvals <= 1000, `expression evaluations per batch: ${maxEvals}`);
  assert.ok(w.profile.incUpdateOk <= 800, `incUpdateOk costs ${w.profile.incUpdateOk} evaluations`);
  assert.ok(w.profile.incCreateOk <= 650, `incCreateOk costs ${w.profile.incCreateOk} evaluations`);
  console.log(`    (worst batch: ${maxAccess} document lookups, ${maxEvals} evaluations; incUpdateOk=${w.profile.incUpdateOk} incCreateOk=${w.profile.incCreateOk})`);
});

test('an observation is simply filed for the record; it never goes through investigation', () => {
  const w = newWorld();
  const clk: Clock = { now: T0 };
  const c = createReport(w, P.worker, clk, { type: 'Positive Observation', description: '' });
  ok(c.commit, 'an observation may have no description');
  assert.equal(stepReport(w, P.reviewer, c.id, 'start_review', clk).commit, null, 'the engine refuses a review of an observation');
  clk.now += MIN;
  const r = stepReport(w, P.reviewer, c.id, 'file_record', clk, { note: 'Good practice noted and shared' });
  ok(r.commit, 'file');
  assert.equal(w.docs[`/reports/${c.id}`].status, 'closed');
  // and an incident cannot be "filed"
  const w2 = newWorld();
  const inc = createReport(w2, P.worker, clk);
  ok(inc.commit, 'incident');
  assert.equal(stepReport(w2, P.reviewer, inc.id, 'file_record', clk, { note: 'Filing an incident' }).commit, null, 'the engine refuses to file an incident');
});

test('an administrator can close a report they investigated or reported, with a written justification, and it is flagged', () => {
  const { w, clk, id } = reportInStage('pending_closure');
  // make the administrator the person who recorded the investigation
  w.docs[`/reports/${id}`] = { ...w.docs[`/reports/${id}`], investigation: { ...w.docs[`/reports/${id}`].investigation, by: P.orgAdmin.id } };
  clk.now += MIN;
  assert.equal(stepReport(w, P.orgAdmin, id, 'close', clk).commit, null, 'the engine asks for a justification');
  const r = stepReport(w, P.orgAdmin, id, 'close', clk, { justification: 'Small crew: nobody else could close it today' });
  ok(r.commit, 'override');
  assert.equal(w.docs[`/reports/${id}`].history.at(-1).override, true);
  // an HSE manager is an approver but not an administrator: cannot override segregation
  const b = reportInStage('pending_closure');
  b.w.docs[`/reports/${b.id}`] = { ...b.w.docs[`/reports/${b.id}`], investigation: { ...b.w.docs[`/reports/${b.id}`].investigation, by: P.approver.id } };
  assert.equal(stepReport(b.w, P.approver, b.id, 'close', b.clk, { justification: 'I investigated it myself but I am the manager' }).commit, null);
});

test('the closure gate: open actions block closing; an approver can pass it in writing', () => {
  const { w, clk, id } = reportInStage('pending_closure');
  clk.now += MIN;
  const ctx = { linkedActions: [{ status: 'OPEN' }, { status: 'CLOSED' }] };
  assert.equal(stepReport(w, P.approver, id, 'close', clk, { context: ctx }).commit, null, 'blocked by an open action');
  const r = stepReport(w, P.approver, id, 'close', clk, { context: ctx, justification: 'The open action is a long-term improvement, tracked separately' });
  ok(r.commit, 'passed in writing by an approver');
  assert.equal(w.docs[`/reports/${id}`].history.at(-1).override, true);
});

// ─── creation: forged reports are refused ─────────────────────────────────

test('creation: forged reports are refused', () => {
  const clk: Clock = { now: T0 };
  const cases: Array<[string, (r: any, c: any) => void]> = [
    ['not draft or submitted', r => { r.status = 'closed'; }],
    ['reported in someone else\'s name', r => { r.reporter_id = 'someone-else'; }],
    ['created in someone else\'s name', r => { r.creator_id = 'someone-else'; }],
    ['client clock for last_transition_at', r => { r.last_transition_at = '2020-01-01T00:00:00Z'; }],
    ['client clock for updated_at', r => { r.updated_at = '2020-01-01T00:00:00Z'; }],
    ['client clock for the stage time', r => { r.stage_times = { submitted: '2020-01-01' }; }],
    ['extra stage_times key', r => { r.stage_times = { submitted: r.stage_times.submitted, closed: r.stage_times.submitted }; }],
    ['counter not bumped to 1', (_r, c) => { c.value = 5; }],
    ['number in the wrong format', r => { r.number = 'INC-9999'; }],
    ['number for another year', r => { r.number = 'INC-2020-0001'; }],
    ['report_year far from now', r => { r.report_year = 2031; r.number = 'INC-2031-0001'; }],
    ['two history entries', r => { r.history = [r.history[0], r.history[0]]; }],
    ['history entry by someone else', r => { r.history[0].user_id = 'someone-else'; }],
    ['history entry with another role', r => { r.history[0].role = 'ADMIN'; }],
    ['history entry in another stage', r => { r.history[0].stage = 'closed'; }],
    ['unknown report type', r => { r.type = 'Rumour'; }],
    ['no description on an incident', r => { r.description = ''; }],
    ['description too long', r => { r.description = 'x'.repeat(8001); }],
    ['no project', r => { delete r.project_id; }],
    ['a project the person is not on', r => { r.project_id = 'other'; }],
    ['another organisation', r => { r.org_id = 'org2'; }],
    ['an extra field', r => { r.admin_approved = true; }],
    ['a missing required field', r => { delete r.details; }],
    ['details not a map', r => { r.details = 'text'; }],
    ['too many witnesses', r => { r.witnesses = Array.from({ length: 51 }, () => ({})); }],
    ['pre-filled triage', r => { r.triage = { by: 'x' }; }],
    ['pre-filled closure', r => { r.closure = { by: 'x' }; }],
    ['pre-filled capa list', r => { r.capa = [{ action: 'x' }]; }],
    ['pre-filled acknowledgements', r => { r.acknowledgements = [{ user_id: 'x', acknowledged_at: 'y' }]; }],
    ['unknown classification', r => { r.classification = 'Catastrophic'; }],
  ];
  for (const [what, tweak] of cases) refused(createReport(newWorld(), P.worker, clk, {}, tweak).commit, what);
  ok(createReport(newWorld(), P.worker, clk).commit, 'control');
  ok(createReport(newWorld(), P.worker, clk, {}, undefined, 'draft').commit, 'a draft is allowed');
});

test('creation: a report cannot be made without consuming its own counter number', () => {
  const clk: Clock = { now: T0 };
  const year = new Date(clk.now).getUTCFullYear();
  const build = () => buildNewReport({ orgId: 'org1', actor: actor(P.worker), content: content(), status: 'submitted', year, n: 1, now: clk.now });
  const op = (b: ReturnType<typeof build>) => ({ kind: 'set' as const, path: '/reports/solo', data: resolveSentinels(b.report, resolver(clk.now)) });
  { const w = newWorld(); refused(w.commit(P.worker.uid, [op(build())], clk.now), 'no counter write'); }
  { const w = newWorld(); refused(w.commit(P.worker.uid, [{ kind: 'set', path: `/counters/inc_org1_${year - 1}`, data: { org_id: 'org1', year: year - 1, value: 1 } }, op(build())], clk.now), 'the wrong year\'s counter'); }
});

test('creation: who may report', () => {
  const clk: Clock = { now: T0 };
  for (const role of ALL_ROLES) {
    const w = newWorld();
    const p = { uid: `uid-x-${role}`, id: `x-${role}`, name: 'x', role, org: 'org1', projects: ['proj'] } as Person;
    w.pointer(p.uid, { docId: p.id, org_id: 'org1', role, project_ids: ['proj'] });
    assert.equal(createReport(w, p, clk).commit.ok, role !== 'CLIENT_VIEWER', `${role} may report`);
  }
  refused(createReport(newWorld(), P.outsider, clk, {}, r => { r.org_id = 'org1'; }).commit, 'into another organisation');
  refused(createReport(newWorld(), P.otherProj, clk).commit, 'a project the person is not on');
});

// ─── steps: forged writes ─────────────────────────────────────────────────

function forge(stage: Stage, who: Person, step: StepId, tweak: (after: any) => void, o: Parameters<typeof stepReport>[5] = {}) {
  const { w, clk, id } = reportInStage(stage);
  clk.now += 10 * MIN;
  const r = stepReport(w, who, id, step, clk, { ...o, tweak });
  assert.ok(r.commit, `the engine itself refused ${step}: ${(r.engine as any).reason}`);
  return r.commit!;
}

test('steps: skipped stages, rewritten history and forged fields are refused', () => {
  {
    const { w, clk, id } = reportInStage('submitted');
    const before = w.docs[`/reports/${id}`];
    const after = {
      ...before, status: 'closed', last_transition_at: new Ts(clk.now), updated_at: new Ts(clk.now),
      stage_times: { ...before.stage_times, closed: new Ts(clk.now) }, closure: { by: P.approver.id, at: new Ts(clk.now), note: 'closed without any review' },
      history: [...before.history, { action: 'close', from: 'submitted', stage: 'closed', user_id: P.approver.id, user_name: 'n', role: P.approver.role, timestamp: 'x', note: 'closed without any review' }],
    };
    refused(w.commit(P.approver.uid, [{ kind: 'update', path: `/reports/${id}`, data: after }], clk.now), 'submitted -> closed');
  }
  const tamper: Array<[string, (a: any) => void]> = [
    ['rewrite an earlier history entry', a => { a.history[0].user_name = 'someone else'; }],
    ['drop an earlier entry', a => { a.history.splice(0, 1); }],
    ['drop the new entry', a => { a.history.pop(); }],
    ['append two entries', a => { a.history.push(a.history.at(-1)); }],
    ['history entry by someone else', a => { a.history.at(-1).user_id = 'someone-else'; }],
    ['history entry with another role', a => { a.history.at(-1).role = 'ADMIN'; }],
    ['history entry with the wrong "from"', a => { a.history.at(-1).from = 'closed'; }],
    ['history entry with an unknown key', a => { a.history.at(-1).secret = 'x'; }],
    ['client clock for last_transition_at', a => { a.last_transition_at = '2020-01-01T00:00:00Z'; }],
    ['old time for last_transition_at', a => { a.last_transition_at = new Ts(T0 - DAY); }],
    ['client clock for updated_at', a => { a.updated_at = new Ts(T0 - DAY); }],
    ['client clock for the new stage time', a => { a.stage_times = { ...a.stage_times, under_review: new Ts(T0 - DAY) }; }],
    ['rewrite an earlier stage time', a => { a.stage_times = { ...a.stage_times, submitted: new Ts(T0 - DAY) }; }],
    ['change the reporter', a => { a.reporter_id = 'someone-else'; }],
    ['change the creator', a => { a.creator_id = 'someone-else'; }],
    ['change the number', a => { a.number = 'INC-2026-0099'; }],
    ['change the organisation', a => { a.org_id = 'org2'; }],
    ['change the project', a => { a.project_id = 'other'; }],
    ['change the type', a => { a.type = 'Positive Observation'; }],
    ['rewrite the description', a => { a.description = 'nothing happened'; }],
    ['smuggle a field in', a => { a.admin_approved = true; }],
  ];
  for (const [what, fn] of tamper) refused(forge('submitted', P.reviewer, 'start_review', fn), `start_review + ${what}`);
  ok(forge('submitted', P.reviewer, 'start_review', () => {}), 'control');
});

test('steps: the signed records cannot be forged', () => {
  const triage = (mut: (a: any) => void) => forge('under_review', P.reviewer, 'assign_investigation', mut, { fields: TRIAGE });
  refused(triage(a => { a.triage.by = P.approver.id; }), 'triage signed as someone else');
  refused(triage(a => { a.triage.at = new Ts(T0 - DAY); }), 'triage with a client time');
  refused(triage(a => { a.triage.classification = 'Catastrophic'; }), 'unknown classification');
  refused(triage(a => { a.triage.classification = 'To Be Determined'; a.classification = 'To Be Determined'; }), 'triage without a classification');
  refused(triage(a => { a.classification = 'Major'; }), 'top-level classification differs from the triage');
  refused(triage(a => { a.triage.actual_severity = 9; }), 'severity out of range');
  refused(triage(a => { a.triage.actual_severity = 3.5; }), 'severity not a whole number');
  refused(triage(a => { a.triage.potential_severity = 1; }), 'potential lower than actual');
  refused(triage(a => { a.triage.rca_required = true; }), 'a root-cause analysis claimed to be required when it is not');
  refused(triage(a => { delete a.investigator_id; }), 'no investigator');
  refused(triage(a => { a.investigator_id = ''; }), 'an empty investigator');
  refused(triage(a => { a.triage.extra = 1; }), 'an extra key');
  // the severity threshold: a high severity MUST be recorded as requiring a root-cause analysis
  const high = forge('under_review', P.reviewer, 'assign_investigation', a => { a.triage.rca_required = false; }, { fields: { ...TRIAGE, actual_severity: 4, potential_severity: 5 } });
  refused(high, 'severity 4/5 recorded as no RCA needed');
  ok(forge('under_review', P.reviewer, 'assign_investigation', () => {}, { fields: { ...TRIAGE, actual_severity: 4, potential_severity: 5 } }), 'severity 4/5 recorded correctly (RCA required)');
  ok(forge('under_review', P.reviewer, 'assign_investigation', () => {}, { fields: { ...TRIAGE, classification: 'Fatal', actual_severity: 1, potential_severity: 1 } }), 'a fatality always needs an RCA');
  refused(forge('under_review', P.reviewer, 'assign_investigation', a => { a.triage.rca_required = false; }, { fields: { ...TRIAGE, classification: 'Fatal', actual_severity: 1, potential_severity: 1 } }), 'a fatality recorded as no RCA needed');

  const inv = (mut: (a: any) => void) => forge('investigation', P.creator, 'complete_investigation', mut, { note: SUMMARY });
  refused(inv(a => { a.investigation.by = P.approver.id; }), 'investigation signed as someone else');
  refused(inv(a => { a.investigation.at = new Ts(T0 - DAY); }), 'investigation with a client time');
  refused(inv(a => { a.investigation.summary = 'a different summary than the history'; }), 'summary differs from the history');
  refused(inv(a => { delete a.investigation; }), 'investigation not recorded');
  refused(inv(a => { a.root_cause = 'Gremlins'; }), 'unknown root cause');
  assert.equal(stepReport(...(() => { const r = reportInStage('investigation'); r.clk.now += MIN; return [r.w, P.creator, r.id, 'complete_investigation', r.clk, { note: 'too short' }] as const; })()).commit, null, 'the engine refuses a short summary');
  refused(inv(a => { a.history.at(-1).note = 'too short'; a.investigation.summary = 'too short'; }), 'a summary that is too short, forced past the engine');
});

test('steps: a root-cause analysis is required above the threshold, in the database too', () => {
  const { w, clk, id } = reportInStage('under_review');
  clk.now += MIN;
  const high = stepReport(w, P.reviewer, id, 'assign_investigation', clk, { fields: { ...TRIAGE, actual_severity: 4, potential_severity: 5 } });
  ok(high.commit, 'assign');
  assert.equal(w.docs[`/reports/${id}`].triage.rca_required, true);
  clk.now += MIN;
  // the engine says so
  assert.equal(stepReport(w, P.creator, id, 'complete_investigation', clk, { note: SUMMARY, context: { rcaRecords: [] } }).commit, null);
  assert.equal(stepReport(w, P.creator, id, 'complete_investigation', clk, { note: SUMMARY, context: { rcaRecords: [{ id: 'rca1', report_id: id }] } }).commit, null, 'and it needs the RCA named');
  // forced past the engine, the database says so too
  const before = w.docs[`/reports/${id}`];
  const forgedAfter = {
    ...before, status: 'pending_closure', last_transition_at: new Ts(clk.now), updated_at: new Ts(clk.now),
    stage_times: { ...before.stage_times, pending_closure: new Ts(clk.now) }, investigation: { by: P.creator.id, at: new Ts(clk.now), summary: SUMMARY },
    history: [...before.history, { action: 'complete_investigation', from: 'investigation', stage: 'pending_closure', user_id: P.creator.id, user_name: 'n', role: P.creator.role, timestamp: 'x', note: SUMMARY }],
  };
  refused(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: forgedAfter }], clk.now), 'completed without naming the RCA');
  const withRca = { ...forgedAfter, investigation: { ...forgedAfter.investigation, rca_id: 'rca1' } };
  ok(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: withRca }], clk.now), 'completed with the RCA named');
});

test('steps: segregation of duties holds in the database', () => {
  const { w, clk, id } = reportInStage('submitted');
  const before = w.docs[`/reports/${id}`];
  const mk = (who: Person) => ({
    ...before, status: 'under_review', last_transition_at: new Ts(clk.now + 1), updated_at: new Ts(clk.now + 1),
    stage_times: { ...before.stage_times, under_review: new Ts(clk.now + 1) },
    history: [...before.history, { action: 'start_review', from: 'submitted', stage: 'under_review', user_id: who.id, user_name: 'n', role: who.role, timestamp: 'x' }],
  });
  // the reporter is the worker; make an HSE officer the reporter instead and let them review their own report
  w.docs[`/reports/${id}`] = { ...before, reporter_id: P.reviewer.id, creator_id: P.reviewer.id };
  refused(w.commit(P.reviewer.uid, [{ kind: 'update', path: `/reports/${id}`, data: { ...mk(P.reviewer), reporter_id: P.reviewer.id, creator_id: P.reviewer.id } }], clk.now + 1), 'reviewing your own report');
  ok(w.commit(P.approver.uid, [{ kind: 'update', path: `/reports/${id}`, data: { ...mk(P.approver), reporter_id: P.reviewer.id, creator_id: P.reviewer.id } }], clk.now + 1), 'someone else reviews it');
});

test('steps: a note is required, the viewer and strangers can do nothing', () => {
  const { w, clk, id } = reportInStage('investigation');
  const before = w.docs[`/reports/${id}`];
  clk.now += MIN;
  const note = (who: Person, text?: string) => ({
    ...before, last_transition_at: new Ts(clk.now), updated_at: new Ts(clk.now),
    history: [...before.history, { action: 'add_note', from: 'investigation', stage: 'investigation', user_id: who.id, user_name: 'n', role: who.role, timestamp: 'x', ...(text !== undefined ? { note: text } : {}) }],
  });
  for (const t of [undefined, '', 'abc']) refused(w.commit(P.reviewer.uid, [{ kind: 'update', path: `/reports/${id}`, data: note(P.reviewer, t) }], clk.now), `note "${t}"`);
  ok(w.commit(P.reviewer.uid, [{ kind: 'update', path: `/reports/${id}`, data: note(P.reviewer, 'Visited the site again') }], clk.now), 'a proper note');
  for (const who of [P.viewer, P.outsider, P.otherProj]) refused(w.commit(who.uid, [{ kind: 'update', path: `/reports/${id}`, data: note(who, 'Visited the site again') }], clk.now), who.role);
});

test('acknowledgements are added one at a time, by the person acknowledging', () => {
  const { w, clk, id } = reportInStage('under_review');
  const before = w.docs[`/reports/${id}`];
  clk.now += MIN;
  const ack = (who: Person, list: any[]) => ({
    ...before, acknowledgements: list, last_transition_at: new Ts(clk.now), updated_at: new Ts(clk.now),
    history: [...before.history, { action: 'acknowledge', from: 'under_review', stage: 'under_review', user_id: who.id, user_name: 'n', role: who.role, timestamp: 'x' }],
  });
  const mine = { user_id: P.creator.id, acknowledged_at: new Date(clk.now).toISOString() };
  ok(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: ack(P.creator, [mine]) }], clk.now), 'my acknowledgement');
  refused(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: ack(P.creator, [{ user_id: P.approver.id, acknowledged_at: 'x' }]) }], clk.now), 'in somebody else\'s name');
  refused(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: ack(P.creator, [mine, { ...mine, user_id: P.reviewer.id }]) }], clk.now), 'two at once');
  refused(w.commit(P.creator.uid, [{ kind: 'update', path: `/reports/${id}`, data: ack(P.creator, [{ ...mine, extra: 1 }]) }], clk.now), 'an extra key');
  refused(w.commit(P.viewer.uid, [{ kind: 'update', path: `/reports/${id}`, data: ack(P.viewer, [{ user_id: P.viewer.id, acknowledged_at: 'x' }]) }], clk.now), 'a client viewer');
});

// ─── deletes, old reports and the upgrade ─────────────────────────────────

test('deletes: only the author of a draft; a submitted report is never deleted', () => {
  const draft = reportInStage('draft');
  refused(draft.w.commit(P.creator.uid, [{ kind: 'delete', path: `/reports/${draft.id}` }], T0 + DAY), 'someone else deletes a draft');
  refused(draft.w.commit(P.approver.uid, [{ kind: 'delete', path: `/reports/${draft.id}` }], T0 + DAY), 'an approver deletes a draft');
  ok(draft.w.commit(P.worker.uid, [{ kind: 'delete', path: `/reports/${draft.id}` }], T0 + DAY), 'the author deletes their own draft');
  for (const stage of ['submitted', 'under_review', 'investigation', 'pending_closure', 'closed', 'cancelled'] as Stage[]) {
    const r = reportInStage(stage);
    for (const p of Object.values(P)) refused(r.w.commit(p.uid, [{ kind: 'delete', path: `/reports/${r.id}` }], T0 + DAY), `${stage}: delete by ${p.id}`);
  }
});

test('old reports are read-only, except an administrator can upgrade one in place, once', () => {
  const legacy = { org_id: 'org1', project_id: 'proj', type: 'Near Miss', status: 'submitted', reporter_id: P.worker.id, description: 'Old report', occurred_at: '2026-01-02', location: { text: 'x' }, details: {}, audit_trail: [{ id: 'a', timestamp: 'x', user_id: 'u', action: 'created' }] };
  const upgrade = (who: Person, mut: (a: any) => void = () => {}, now = T0) => {
    const w = newWorld();
    w.seed('/reports/old', structuredClone(legacy));
    const after: any = {
      ...legacy, number: 'INC-2026-0001', report_year: 2026, upgraded: true,
      history: [{ action: 'upgrade', from: 'submitted', stage: 'submitted', user_id: who.id, user_name: 'n', role: who.role, timestamp: 'x', note: 'Upgraded' }],
      stage_times: { submitted: new Ts(now) }, last_transition_at: new Ts(now), updated_at: new Ts(now),
    };
    mut(after);
    return w.commit(who.uid, [{ kind: 'set', path: '/counters/inc_org1_2026', data: { org_id: 'org1', year: 2026, value: 1 } }, { kind: 'update', path: '/reports/old', data: after }], now);
  };
  ok(upgrade(P.orgAdmin), 'an organisation administrator');
  ok(upgrade(P.admin), 'the platform administrator');
  for (const who of [P.approver, P.reviewer, P.creator, P.worker, P.viewer, P.outsider]) refused(upgrade(who), `${who.role} cannot upgrade`);
  const bad: Array<[string, (a: any) => void]> = [
    ['also changing the description', a => { a.description = 'edited'; }],
    ['also changing the status', a => { a.status = 'closed'; a.history[0].stage = 'closed'; a.history[0].from = 'closed'; a.stage_times = { closed: a.stage_times.submitted }; }],
    ['removing the audit trail', a => { delete a.audit_trail; }],
    ['not marked upgraded', a => { a.upgraded = false; }],
    ['wrong year', a => { a.report_year = 2025; a.number = 'INC-2025-0001'; }],
    ['bad number', a => { a.number = 'INC-1'; }],
    ['history says create', a => { a.history[0].action = 'create'; }],
    ['two history entries', a => { a.history.push(a.history[0]); }],
    ['client clock', a => { a.updated_at = new Ts(T0 - DAY); }],
  ];
  for (const [what, mut] of bad) refused(upgrade(P.orgAdmin, mut), what);
  // an old report cannot be progressed or edited by anyone until it is upgraded
  const w = newWorld();
  w.seed('/reports/old', structuredClone(legacy));
  for (const who of [P.admin, P.orgAdmin, P.approver, P.reviewer, P.worker]) refused(w.commit(who.uid, [{ kind: 'update', path: '/reports/old', data: { ...legacy, status: 'closed' } }], T0), `old report edited by ${who.id}`);
  // deleting an old report: administrators only
  for (const [who, may] of [[P.admin, true], [P.orgAdmin, true], [P.approver, false], [P.worker, false], [P.viewer, false], [P.outsider, false]] as Array<[Person, boolean]>) {
    const w2 = newWorld(); w2.seed('/reports/old', structuredClone(legacy));
    assert.equal(w2.commit(who.uid, [{ kind: 'delete', path: '/reports/old' }], T0).ok, may, `delete old by ${who.id}`);
  }
});

// ─── creating in a later stage, and reading ───────────────────────────────

test('creation: a report cannot be born in a later stage, however consistent its history looks', () => {
  for (const stage of STAGES.filter(s => s !== 'draft' && s !== 'submitted')) {
    const w = newWorld();
    const made = createReport(w, P.worker, { now: T0 }, {}, undefined, stage as any);
    refused(made.commit, `born ${stage}`);
    assert.equal(w.docs[`/reports/${made.id}`], undefined, `${stage}: no report was written`);
    assert.equal(w.docs[made.counterPath], undefined, `${stage}: no number was consumed`);
  }
  for (const stage of ['draft', 'submitted'] as const) { const w = newWorld(); ok(createReport(w, P.worker, { now: T0 }, {}, undefined, stage).commit, stage); }
});

// The read rule of `reports` is the hand-written isAccessible() at the top of firestore.rules (not generated, so the
// simulator does not have it). This is a copy of those helpers, and a guard that fails if the real text ever differs.
const LEGACY_HELPERS = `
    function myOrgId() { return myPointer().org_id; }
    function myRole() { return myPointer().role; }
    function myProjectIds() { return myPointer().get('project_ids', []); }
    function isProjectRestricted() { return !(myRole() in ['ADMIN', 'ORG_ADMIN']); }
    function isOrgScoped(data) { return isSignedIn() && (myRole() == 'ADMIN' || data.org_id == myOrgId()); }
    function isAccessible(data) {
      return isOrgScoped(data) &&
        (!isProjectRestricted() ||
         !('project_id' in data) ||
         data.project_id in myProjectIds());
    }`;

test('reading: the people of the organisation and project can read a report, nobody else can', () => {
  const real = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const norm = (t: string) => t.replace(/\s+/g, '');
  const body = (text: string, name: string) => new RegExp(`function ${name}\\([^)]*\\) \\{[^}]*\\}`).exec(text)?.[0] ?? '';
  for (const name of ['isAccessible', 'isProjectRestricted']) assert.equal(norm(body(real, name)), norm(body(LEGACY_HELPERS, name)), `${name} in firestore.rules no longer matches the copy this test uses`);
  assert.ok(norm(real).includes(norm("(myRole() == 'ADMIN' || data.org_id == myOrgId())")), 'isOrgScoped changed');
  assert.ok(norm(real).includes(norm('allow read: if isAccessible(resource.data);')) , 'the reports read rule changed');

  const base = newWorld();
  const w = new World(rules.functions + LEGACY_HELPERS, rules.matches);
  w.docs = { ...base.docs };
  const made = createReport(w, P.worker, { now: T0 });
  ok(made.commit, 'control');
  const path = `/reports/${made.id}`;
  const cases: Array<[Person, boolean, string]> = [
    [P.worker, true, 'a worker of the project'], [P.reviewer, true, 'an HSE officer of the project'], [P.approver, true, 'an HSE manager'],
    [P.creator, true, 'a supervisor of the project'], [P.orgAdmin, true, 'an organisation administrator'], [P.admin, true, 'the platform administrator'],
    [P.viewer, true, 'a read-only client viewer of the project (a known limit: injury details are not private yet)'],
    [P.outsider, false, 'another organisation'], [P.otherProj, false, 'someone on another project'],
  ];
  for (const [who, want, label] of cases) assert.equal(w.canRead(who.uid, path, T0), want, label);
  assert.equal(w.canRead(null, path, T0), false, 'signed out');
});

// ─── private injury details ───────────────────────────────────────────────

const INJURY = { person_name: 'Omar Test', designation: 'Rigger', nature_of_injury: 'Sprain', body_part_affected: 'Ankle', treatment_given: 'Ice pack' };
const injuryReport = (w: World, who: Person = P.worker, clk: Clock = { now: T0 }, over: Record<string, unknown> = {}, tweak?: any, status?: 'draft' | 'submitted', tweakPrivate?: any) =>
  createReport(w, who, clk, { type: 'Lost Time Injury (LTI)', details: { ...INJURY }, ...over }, tweak, status, tweakPrivate);

test('private injury: it is written with the report in one batch, holds exactly the injury details, and the report holds none', () => {
  const w = newWorld();
  const made = injuryReport(w);
  ok(made.commit, 'create');
  assert.equal(made.hasPrivate, true);
  assert.deepEqual(w.docs[made.privatePath], { org_id: 'org1', project_id: 'proj', report_id: made.id, reporter_id: 'w', injury: INJURY });
  const report = w.docs[`/reports/${made.id}`];
  for (const k of PRIVATE_DETAIL_KEYS) assert.equal(k in report.details, false, `${k} is not in the report`);
  // a report with no injury section has no private document
  const near = createReport(w, P.worker, { now: T0 + MIN });
  ok(near.commit, 'near miss');
  assert.equal(near.hasPrivate, false);
  assert.equal(w.docs[near.privatePath], undefined);
});

test('private injury: forged creations are refused', () => {
  const clk: Clock = { now: T0 };
  const attempt = (tweakPrivate: (p: any) => void, tweak?: (r: any) => void, who: Person = P.worker) => injuryReport(newWorld(), who, clk, {}, tweak, undefined, tweakPrivate).commit;
  ok(attempt(() => {}), 'control');
  const bad: Array<[string, (p: any) => void]> = [
    ['claiming another reporter', p => { p.reporter_id = 'someone-else'; }],
    ['another organisation', p => { p.org_id = 'org9'; }],
    ['another project', p => { p.project_id = 'other'; }],
    ['a different report id', p => { p.report_id = 'x'; }],
    ['an unknown field', p => { p.extra = 1; }],
    ['no injury map', p => { delete p.injury; }],
    ['an empty injury map', p => { p.injury = {}; }],
    ['an injury that is not a map', p => { p.injury = 'text'; }],
    ['an unknown injury field', p => { p.injury = { ...p.injury, sneaky: 'x' }; }],
    ['a value that is not text', p => { p.injury.person_name = 5; }],
    ['a value that is too long', p => { p.injury.person_name = 'x'.repeat(MAX.injury + 1); }],
  ];
  for (const [what, mut] of bad) refused(attempt(mut), what);
  // a value of exactly the limit is fine
  ok(attempt(p => { p.injury.person_name = 'x'.repeat(MAX.injury); }), 'the limit itself');
  // the report must not keep the injury details itself, even if the private document is there too
  refused(attempt(() => {}, r => { r.details = { ...INJURY }; }), 'injury details left in the report');
  for (const k of PRIVATE_DETAIL_KEYS) refused(attempt(() => {}, r => { r.details = { [k]: 'x' }; }), `${k} left in the report`);
  // nobody who cannot report can
  refused(attempt(() => {}, undefined, P.viewer), 'a read-only client viewer');
});

test('private injury: it cannot be made on its own, or for a report that already exists', () => {
  const w = newWorld();
  const priv = { org_id: 'org1', project_id: 'proj', report_id: 'ghost', reporter_id: 'w', injury: INJURY };
  refused(w.commit(P.worker.uid, [{ kind: 'set', path: '/report_private/ghost', data: priv }], T0), 'for a report that does not exist');
  // a report made earlier without one: nobody can add one later
  const near = createReport(w, P.worker, { now: T0 });
  ok(near.commit, 'near miss');
  for (const who of [P.worker, P.reviewer, P.approver, P.admin]) {
    refused(w.commit(who.uid, [{ kind: 'set', path: `/report_private/${near.id}`, data: { ...priv, report_id: near.id } }], T0 + MIN), `${who.role} adding one later`);
  }
});

test('private injury: only HSE staff, the reporter and the investigator of that report can read it', () => {
  const w = newWorld();
  const sup2 = mk('sup2', 'SUPERVISOR');
  w.pointer(sup2.uid, { docId: sup2.id, org_id: sup2.org, role: sup2.role, project_ids: sup2.projects });
  const clk: Clock = { now: T0 };
  const made = injuryReport(w, P.worker, clk);
  ok(made.commit, 'create');
  const may = (who: Person | null) => w.canRead(who ? who.uid : null, made.privatePath, clk.now);
  const everyone: Array<[Person | null, string]> = [
    [P.worker, 'the reporter'], [P.reviewer, 'an HSE officer'], [P.approver, 'an HSE manager'], [P.orgAdmin, 'an organisation administrator'], [P.admin, 'the administrator'],
    [P.creator, 'a supervisor'], [P.receiver, 'another worker'], [sup2, 'another supervisor'], [P.viewer, 'a client viewer'],
    [P.outsider, 'an HSE manager of another organisation'], [P.otherProj, 'an HSE officer of another project'], [null, 'nobody signed in'],
  ];
  const expected = (names: string[]) => Object.fromEntries(everyone.map(([, label]) => [label, names.includes(label)]));
  const actual = () => Object.fromEntries(everyone.map(([who, label]) => [label, may(who)]));
  const HSE = ['an HSE officer', 'an HSE manager', 'an organisation administrator', 'the administrator'];

  assert.deepEqual(actual(), expected(['the reporter', ...HSE]), 'before an investigator is named');
  clk.now += 10 * MIN; ok(stepReport(w, P.reviewer, made.id, 'start_review', clk).commit, 'review');
  clk.now += 10 * MIN; ok(stepReport(w, P.reviewer, made.id, 'assign_investigation', clk, { fields: TRIAGE }).commit, 'assign');
  assert.deepEqual(actual(), expected(['the reporter', 'a supervisor', ...HSE]), 'the investigator can read it once named');
  clk.now += 10 * MIN; ok(stepReport(w, P.approver, made.id, 'reassign_investigator', clk, { note: 'Moved to the night shift', fields: { investigator_id: P.receiver.id } }).commit, 'reassign');
  assert.deepEqual(actual(), expected(['the reporter', 'another worker', ...HSE]), 'when the investigator changes, so does who can read it');
  // and it follows the report to the end
  clk.now += 10 * MIN; ok(stepReport(w, P.approver, made.id, 'complete_investigation', clk, { note: 'The board was not tied off; the carrier lost grip.' }).commit, 'complete');
  clk.now += 10 * MIN; ok(stepReport(w, P.orgAdmin, made.id, 'close', clk).commit, 'close');
  assert.deepEqual(actual(), expected(['the reporter', 'another worker', ...HSE]), 'after closing');
});

test('private injury: it is never changed, and deleted only with its draft report', () => {
  const clk: Clock = { now: T0 };
  const w = newWorld();
  const made = injuryReport(w, P.worker, clk);
  ok(made.commit, 'create');
  const doc = w.docs[made.privatePath];
  for (const who of [P.worker, P.reviewer, P.approver, P.orgAdmin, P.admin]) {
    refused(w.commit(who.uid, [{ kind: 'update', path: made.privatePath, data: { ...doc, injury: { ...doc.injury, person_name: 'Changed' } } }], T0 + MIN), `${who.role} changing it`);
    refused(w.commit(who.uid, [{ kind: 'delete', path: made.privatePath }], T0 + MIN), `${who.role} deleting it from a submitted report`);
  }
  assert.deepEqual(w.docs[made.privatePath], doc, 'untouched');

  // a draft: its author deletes the report and the private document together
  const w2 = newWorld();
  const draft = injuryReport(w2, P.worker, clk, {}, undefined, 'draft');
  ok(draft.commit, 'draft');
  refused(w2.commit(P.reviewer.uid, [{ kind: 'delete', path: draft.privatePath }], T0 + MIN), 'someone else deleting a draft\'s private document');
  ok(w2.commit(P.worker.uid, [{ kind: 'delete', path: `/reports/${draft.id}` }, { kind: 'delete', path: draft.privatePath }], T0 + MIN), 'the author deleting both');
  assert.equal(w2.docs[draft.privatePath], undefined); assert.equal(w2.docs[`/reports/${draft.id}`], undefined);

  // a private document left behind by a deleted report can be cleared by staff of that organisation only
  const w3 = newWorld();
  w3.seed('/report_private/orphan', { org_id: 'org1', project_id: 'proj', report_id: 'orphan', reporter_id: 'w', injury: INJURY });
  refused(w3.commit(P.outsider.uid, [{ kind: 'delete', path: '/report_private/orphan' }], T0), 'another organisation');
  refused(w3.commit(P.viewer.uid, [{ kind: 'delete', path: '/report_private/orphan' }], T0), 'a client viewer');
  ok(w3.commit(P.reviewer.uid, [{ kind: 'delete', path: '/report_private/orphan' }], T0), 'staff of the organisation');
});
