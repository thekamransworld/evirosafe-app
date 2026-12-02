// The pure layers of the incident system: the model's table of truth, the actor rules and gates, every step's happy
// path and refusals, new-report validation (including what the real form submits for each report type), the write
// plans, who is told, the guided wizard's mapping, and that the generated documentation is current.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as M from '../src/lib/incidents/model';
import {
  LEGACY_MESSAGE, availableSteps, canReport, checkActor, gatesFor, isNonIncident, normalizeStage, prepareTransition, validateNewReport,
  type IncidentDoc,
} from '../src/lib/incidents/engine';
import { buildNewReport, planTransitionWrite } from '../src/lib/incidents/writes';
import { planNotifications, type NotifyStep, type NotifyUser } from '../src/lib/incidents/notify';
import { wizardToContent } from '../src/lib/incidents/wizard';
import { buildPrivateDoc, canSeeInjury, injuryRows, splitPrivate } from '../src/lib/incidents/private';
import { buildNotification, NOTIFICATION_KEYS, NOTIFICATION_REQUIRED } from '../src/lib/shared/notifications';
import { formatNumber } from '../src/lib/shared/counters';
import { SERVER_TIME } from '../src/lib/shared/writes';
// @ts-ignore (plain .mjs, no types)
import { buildIncidentsDoc } from '../scripts/incidents-docs-lib.mjs';
// @ts-ignore
import { extractBlock } from '../scripts/rules-lib.mjs';
import { ALL_ROLES, P, T0, MIN, TRIAGE, createReport, content, detailsFor, formData, newWorld, type Clock } from './helpers/incidentFixtures';

const { STEPS, STAGES } = M;
const STEP_IDS = Object.keys(STEPS) as M.StepId[];
const NOW = Date.UTC(2026, 10, 14, 7, 0, 0);
const ISO = new Date(NOW).toISOString();

/** A numbered report; the people are plain ids: w reported it, inv investigates, rec recorded the investigation. */
const D = (over: Record<string, unknown> = {}): IncidentDoc => ({
  id: 'r1', org_id: 'org1', project_id: 'proj', number: 'INC-2026-0001', report_year: 2026, type: 'Near Miss', status: 'submitted',
  reporter_id: 'w', creator_id: 'w', history: [], ...over,
}) as IncidentDoc;
const A = (role: string, id = 'x') => ({ id, name: `${id} name`, role });
const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => { assert.equal(r.ok, true, JSON.stringify(r)); return r as any; };
const refusal = (r: { ok: boolean; reason?: string }) => { assert.equal(r.ok, false); return (r as any).reason as string; };
const LONG_NOTE = 'The board was not tied off; the carrier lost grip on the stairs.';

// ─── the model ────────────────────────────────────────────────────────────

test('model: every step is well formed', () => {
  const labels = new Set<string>();
  const recordWrites = new Set([...Object.keys(M.RECORD_FIELDS), ...Object.keys(M.FIELD_SPECS), 'acknowledgements']);
  for (const [id, d] of Object.entries(STEPS)) {
    assert.equal(d.id, id, `${id}: id matches its key`);
    assert.ok(d.label && !labels.has(d.label), `${id}: a unique label`); labels.add(d.label);
    assert.ok(d.from.length > 0 && d.from.every(s => (STAGES as readonly string[]).includes(s)), `${id}: from`);
    assert.ok(d.to === 'SAME' || (STAGES as readonly string[]).includes(d.to), `${id}: to`);
    assert.ok(d.roles.length > 0 && d.roles.every(r => (ALL_ROLES as readonly string[]).includes(r)), `${id}: roles`);
    assert.ok(!d.roles.includes('CLIENT_VIEWER' as any), `${id}: a read-only viewer never acts`);
    assert.ok(['any', 'reporter', 'reviewer', 'investigator', 'closer'].includes(d.actor), `${id}: actor rule`);
    assert.ok(['primary', 'neutral', 'warning', 'danger'].includes(d.tone), `${id}: tone`);
    for (const w of d.writes) assert.ok(recordWrites.has(w), `${id}: writes ${w}, a field the rules know`);
    for (const w of d.requiredWrites ?? []) assert.ok(d.writes.includes(w), `${id}: a required write is a write`);
    if (d.record) { assert.ok(d.record in M.RECORD_FIELDS, `${id}: record`); assert.ok(d.writes.includes(d.record), `${id}: the record is among its writes`); }
    if (d.minNote !== undefined) assert.ok(d.reason, `${id}: a minimum note length needs a note`);
    if (d.append) { assert.equal(id, 'acknowledge'); assert.ok(d.writes.includes(d.append.field)); }
    assert.ok(!(d.onlyTypes && d.exceptTypes), `${id}: not both only and except`);
    for (const t of [...(d.onlyTypes ?? []), ...(d.exceptTypes ?? [])]) assert.ok((M.REPORT_TYPES as readonly string[]).includes(t), `${id}: type ${t}`);
    if (d.to !== 'SAME') assert.ok(!d.from.includes(d.to), `${id}: it moves somewhere`);
  }
  assert.equal(STEP_IDS.length, 13);
});

test('model: the stage graph has no dead ends and an incident cannot skip its investigation', () => {
  const stepsFor = (type: string, skip: readonly string[] = []) => Object.values(STEPS).filter(d => M.stepAppliesToType(d, type) && d.to !== 'SAME' && !skip.includes(d.id));
  const reach = (type: string, start: M.Stage, banned: readonly M.Stage[] = [], skip: readonly string[] = []) => {
    const seen = new Set<M.Stage>([start]);
    for (let grew = true; grew;) {
      grew = false;
      for (const d of stepsFor(type, skip)) for (const f of d.from) if (seen.has(f) && !seen.has(d.to as M.Stage) && !banned.includes(d.to as M.Stage)) { seen.add(d.to as M.Stage); grew = true; }
    }
    return seen;
  };
  for (const type of M.REPORT_TYPES) {
    const all = reach(type, 'draft');
    const observation = isNonIncident(type);
    // every type reaches every stage, except that an observation is never "under review", and reaches the
    // investigation stages only through a reopen
    for (const s of STAGES) assert.equal(all.has(s), !(observation && s === 'under_review'), `${type}: reaches ${s}`);
    if (observation) for (const s of ['investigation', 'pending_closure'] as const) assert.equal(reach(type, 'draft', [], ['reopen']).has(s), false, `${type}: only a reopen leads to ${s}`);
    // an incident that avoids the investigation stage cannot be closed
    if (!observation) assert.equal(reach(type, 'submitted', ['investigation']).has('closed'), false, `${type}: no way round the investigation`);
    else assert.equal(reach(type, 'submitted', ['investigation']).has('closed'), true, `${type}: filed for the record`);
  }
  // terminal stages: cancelled is final; closed only reopens
  assert.deepEqual(Object.values(STEPS).filter(d => d.from.includes('cancelled')).map(d => d.id), []);
  assert.deepEqual(Object.values(STEPS).filter(d => d.from.includes('closed') && d.to !== 'SAME').map(d => d.id), ['reopen']);
  assert.deepEqual(Object.values(STEPS).filter(d => d.from.includes('draft') && d.to !== 'SAME').map(d => d.id).sort(), ['submit', 'withdraw']);
});

test('model: the tables are complete and agree with each other', () => {
  for (const s of STAGES) { assert.ok(M.STAGE_LABEL[s] && M.STAGE_HELP[s], s); }
  assert.deepEqual([...M.OPEN_STAGES, ...M.TERMINAL_STAGES].sort(), [...STAGES].sort());
  assert.ok(M.CREATE_STAGES.every(s => ['draft', 'submitted'].includes(s)));
  assert.deepEqual([...M.DELETE_STAGES], ['draft']);
  const sub = (a: readonly string[], b: readonly string[], what: string) => { for (const x of a) assert.ok(b.includes(x), `${what}: ${x}`); };
  sub(M.CONTENT_REQUIRED, M.CONTENT_KEYS, 'required content is content');
  sub(M.CONTENT_KEYS, M.CREATE_KEYS, 'content can be created');
  sub(M.CREATE_REQUIRED, M.CREATE_KEYS, 'required keys can be created');
  sub(M.UPGRADE_KEYS.filter(k => k !== 'upgraded'), M.CREATE_KEYS, 'an upgrade adds what a new report has');
  for (const [name, list] of [['LIST_KEYS', M.LIST_KEYS], ['PLAIN_LIST_KEYS', M.PLAIN_LIST_KEYS], ['MAP_KEYS', M.MAP_KEYS], ['OPTIONAL_STRINGS', M.OPTIONAL_STRINGS], ['OPTIONAL_BOOLS', M.OPTIONAL_BOOLS]] as const) sub(list, M.CONTENT_KEYS, name);
  sub(['action', 'from', 'stage', 'user_id', 'user_name', 'role', 'timestamp', 'note', 'override', 'justification', 'changes'], M.HISTORY_KEYS, 'history keys');
  assert.equal(M.COUNTER.kind, 'inc'); assert.equal(M.COUNTER.prefix, 'INC');
  assert.equal(formatNumber('inc', 2026, 7), 'INC-2026-0007');
  assert.equal(formatNumber('inc', 2026, 12345), 'INC-2026-12345');
  assert.deepEqual([...M.UPGRADE_ROLES], [...M.OVERRIDERS]);
  assert.deepEqual(Object.keys(M.NOTIFY).sort(), ['create', ...STEP_IDS].sort(), 'every step, and creation, says who is told');
  for (const who of Object.values(M.NOTIFY)) for (const a of who) assert.ok(a in M.AUDIENCE_LABEL, a);
  assert.deepEqual(M.NOTIFY.acknowledge, []);
  // the draft text must not promise what the database does not enforce (a draft is readable by the project)
  assert.ok(!/sees it as theirs|private|only .* sees/i.test(M.STAGE_HELP.draft), M.STAGE_HELP.draft);
});

test('model: when a root-cause analysis is required, and what counts in statistics', () => {
  for (let actual = 1; actual <= 5; actual++) for (let potential = actual; potential <= 5; potential++) for (const c of M.CLASSIFICATIONS) {
    const want = actual >= 4 || potential >= 4 || c === 'Major' || c === 'Fatal';
    assert.equal(M.rcaRequired(actual, potential, c), want, `${actual}/${potential}/${c}`);
  }
  assert.equal(M.rcaRequired(3, 3, 'Moderate'), false);
  assert.equal(M.rcaRequired(2, 4, 'Minor'), true, 'potential severity counts');
  assert.equal(M.rcaRequired(1, 1, 'Fatal'), true, 'classification counts');
  assert.equal(M.RCA_SEVERITY_THRESHOLD, 4);
  for (const s of STAGES) assert.equal(M.countsInStatistics({ status: s }), s !== 'draft' && s !== 'cancelled', s);
  for (const odd of [{}, { status: undefined }, { status: 'Open' }, null, undefined]) assert.equal(M.countsInStatistics(odd as any), true, 'an old or odd report still counts');
});

// ─── actor rules ──────────────────────────────────────────────────────────

test('actors: a role outside the step is refused, and the message says who may', () => {
  const r = checkActor(STEPS.close, D({ status: 'pending_closure' }), A('WORKER', 'z'));
  assert.equal(r.ok, false);
  assert.match((r as any).reason, /Your role \(WORKER\) cannot close incident\. Allowed: admin, org admin, hse manager\./);
  assert.match(refusal(checkActor(STEPS.submit, D({ status: 'draft' }), A('CLIENT_VIEWER', 'w'))), /Allowed: site staff\./);
  assert.match(refusal(checkActor(STEPS.close, D(), { id: 'z', name: 'z', role: '' })), /Your role \(unknown\)/);
});

test('actors: the reporter rule, the reviewer rule, the investigator rule and the closer rule', () => {
  // reporter: only the person who reported it
  assert.deepEqual(checkActor(STEPS.submit, D({ status: 'draft' }), A('WORKER', 'w')), { ok: true, override: false });
  assert.match(refusal(checkActor(STEPS.submit, D({ status: 'draft' }), A('SUPERVISOR', 'x'))), /Only the person who reported it/);
  // reviewer: anyone allowed EXCEPT the reporter
  assert.deepEqual(checkActor(STEPS.start_review, D(), A('HSE_OFFICER', 'rev')), { ok: true, override: false });
  assert.match(refusal(checkActor(STEPS.start_review, D({ reporter_id: 'rev' }), A('HSE_OFFICER', 'rev'))), /You reported this, so someone else must review it/);
  // investigator: the assigned person, or an approver
  const inv = D({ status: 'investigation', investigator_id: 'inv' });
  assert.deepEqual(checkActor(STEPS.complete_investigation, inv, A('SUPERVISOR', 'inv')), { ok: true, override: false });
  assert.deepEqual(checkActor(STEPS.complete_investigation, inv, A('HSE_MANAGER', 'app')), { ok: true, override: false });
  assert.match(refusal(checkActor(STEPS.complete_investigation, inv, A('SUPERVISOR', 'other'))), /Only the assigned investigator, or an approver/);
  assert.match(refusal(checkActor(STEPS.complete_investigation, D({ status: 'investigation' }), A('SUPERVISOR', 'other'))), /No investigator is assigned yet/);
  // closer: not the reporter, not the person who recorded the investigation
  const pc = D({ status: 'pending_closure', investigation: { by: 'rec', summary: 'x' } });
  assert.deepEqual(checkActor(STEPS.close, pc, A('HSE_MANAGER', 'app')), { ok: true, override: false });
  assert.match(refusal(checkActor(STEPS.close, { ...pc, reporter_id: 'app' }, A('HSE_MANAGER', 'app'))), /You reported this, so someone else must close it/);
  assert.match(refusal(checkActor(STEPS.close, pc, A('HSE_MANAGER', 'rec'))), /You recorded the investigation, so someone else must close it/);
  assert.match(refusal(checkActor(STEPS.close, { ...pc, reporter_id: 'rec' }, A('HSE_MANAGER', 'rec'))), /You reported this/, 'being the reporter is named first');
  // an actor with no id never matches anything by accident
  assert.equal(checkActor(STEPS.start_review, D({ reporter_id: '' }), { id: '', name: '', role: 'HSE_OFFICER' }).ok, true);
  assert.equal(checkActor(STEPS.submit, D({ status: 'draft', reporter_id: '' }), { id: '', name: '', role: 'WORKER' }).ok, false);
  // 'any' only needs the role
  for (const role of STEPS.add_note.roles) assert.equal(checkActor(STEPS.add_note, D(), A(role, 'z')).ok, true, role);
});

test('actors: only an administrator can override a segregation rule, and only in writing', () => {
  const own = D({ reporter_id: 'adm' });
  const r0: any = checkActor(STEPS.start_review, own, A('ADMIN', 'adm'));
  assert.equal(r0.ok, false); assert.equal(r0.overridable, true);
  assert.match(r0.reason, /As an administrator you can override this with a written justification\./);
  for (const short of ['', '   ', 'too short', undefined]) assert.equal(checkActor(STEPS.start_review, own, A('ADMIN', 'adm'), short).ok, false, `"${short}"`);
  assert.deepEqual(checkActor(STEPS.start_review, own, A('ADMIN', 'adm'), 'ten chars!!'), { ok: true, override: true });
  assert.deepEqual(checkActor(STEPS.start_review, own, A('ORG_ADMIN', 'adm'), '  ten chars!!  '), { ok: true, override: true });
  assert.equal(checkActor(STEPS.start_review, own, A('ADMIN', 'adm'), '123456789').ok, false, 'nine characters is not enough');
  // an HSE manager is an approver, not an overrider
  const m: any = checkActor(STEPS.close, D({ status: 'pending_closure', reporter_id: 'app' }), A('HSE_MANAGER', 'app'), 'a long enough written justification');
  assert.equal(m.ok, false); assert.equal(m.overridable, undefined);
  // nobody overrides a role they do not have
  assert.equal(checkActor(STEPS.close, D(), A('WORKER', 'z'), 'a long enough written justification').ok, false);
  // acting within the rules needs no override
  assert.deepEqual(checkActor(STEPS.start_review, D(), A('ADMIN', 'adm'), 'unneeded justification'), { ok: true, override: false });
});

// ─── gates ────────────────────────────────────────────────────────────────

test('gates: closing waits for every linked action; an investigation waits for a required RCA', () => {
  const pc = D({ status: 'pending_closure' });
  assert.deepEqual(gatesFor('close', pc, {}).map(g => [g.id, g.ok, g.overridable]), [['actions_verified', true, true]]);
  const one: any = gatesFor('close', pc, { linkedActions: [{ status: 'OPEN' }, { status: 'CLOSED' }, { status: 'CANCELLED' }] })[0];
  assert.equal(one.ok, false); assert.equal(one.reason, '1 linked action is not yet verified and closed.');
  const two: any = gatesFor('close', pc, { linkedActions: [{ status: 'OPEN' }, { status: 'COMPLETED' }] })[0];
  assert.equal(two.reason, '2 linked actions are not yet verified and closed.', 'a completed but unverified action still blocks');
  assert.equal(gatesFor('close', pc, { linkedActions: [{ status: 'CLOSED' }, { status: 'CANCELLED' }] })[0].ok, true);

  const needs = D({ status: 'investigation', triage: { by: 'rev', classification: 'Major', actual_severity: 4, potential_severity: 4, rca_required: true } });
  const none: any = gatesFor('complete_investigation', needs, { rcaRecords: [{ id: 'rca1', report_id: 'someone-else' }] })[0];
  assert.equal(none.ok, false); assert.equal(none.overridable, false, 'nobody can pass a missing RCA');
  assert.match(none.reason, /root-cause analysis \(RCA\) is required/);
  assert.equal(gatesFor('complete_investigation', needs, { rcaRecords: [{ id: 'rca1', report_id: 'r1' }] })[0].ok, true);
  assert.deepEqual(gatesFor('complete_investigation', D({ status: 'investigation', triage: { rca_required: false } as any }), {}), []);
  assert.deepEqual(gatesFor('complete_investigation', D({ status: 'investigation' }), {}), [], 'no triage record: no gate');
  for (const id of STEP_IDS.filter(s => s !== 'close' && s !== 'complete_investigation')) assert.deepEqual(gatesFor(id, needs, {}), [], id);
});

test('available steps: what the screen shows, and why each "no"', () => {
  const ids = (list: ReturnType<typeof availableSteps>) => list.map(o => o.def.id);
  // a submitted report: the reviewer can take it, the reporter cannot, an outsider role sees only what any staff may do
  const sub = D();
  const byReviewer = availableSteps(sub, A('HSE_OFFICER', 'rev'));
  assert.deepEqual(ids(byReviewer), ['start_review', 'withdraw', 'cancel', 'acknowledge', 'add_note']);
  assert.equal(byReviewer.find(o => o.def.id === 'start_review')!.enabled, true);
  assert.equal(byReviewer.find(o => o.def.id === 'withdraw')!.enabled, false, 'only the reporter withdraws');
  const byReporter = availableSteps(sub, A('WORKER', 'w'));
  const start = byReporter.find(o => o.def.id === 'start_review')!;
  assert.equal(start.enabled, false); assert.match(start.reason!, /Your role \(WORKER\) cannot take for review/);
  assert.equal(byReporter.find(o => o.def.id === 'withdraw')!.enabled, true);
  // the reporter who is an administrator may take it, but only in writing
  const own = availableSteps(D({ reporter_id: 'adm' }), A('ADMIN', 'adm')).find(o => o.def.id === 'start_review')!;
  assert.equal(own.enabled, true, 'clickable: it opens the written-justification form'); assert.equal(own.needsOverride, true); assert.match(own.reason!, /segregation of duties/);
  // anyone who may not override is locked out, with the reason and no way in
  const locked = availableSteps(D({ reporter_id: 'rev' }), A('HSE_OFFICER', 'rev')).find(o => o.def.id === 'start_review')!;
  assert.equal(locked.enabled, false); assert.equal(locked.needsOverride, undefined); assert.match(locked.reason!, /segregation of duties/);
  // observations and incidents differ
  assert.ok(!ids(availableSteps(D({ type: 'Positive Observation' }), A('HSE_OFFICER', 'rev'))).includes('start_review'));
  assert.ok(ids(availableSteps(D({ type: 'Positive Observation' }), A('HSE_OFFICER', 'rev'))).includes('file_record'));
  assert.ok(!ids(availableSteps(D(), A('HSE_OFFICER', 'rev'))).includes('file_record'));
  // the soft gate: an approver passes it in writing, anyone else is blocked with the reason
  const pc = D({ status: 'pending_closure', investigation: { by: 'rec', summary: 'x' } });
  const open = { linkedActions: [{ status: 'OPEN' }] };
  const approver = availableSteps(pc, A('HSE_MANAGER', 'app'), open).find(o => o.def.id === 'close')!;
  assert.equal(approver.enabled, true); assert.equal(approver.needsOverride, true); assert.match(approver.reason!, /1 linked action is not yet verified and closed/);
  assert.equal(availableSteps(pc, A('HSE_MANAGER', 'app'), {}).find(o => o.def.id === 'close')!.needsOverride, undefined);
  // the hard gate blocks everyone, an administrator included
  const rca = D({ status: 'investigation', investigator_id: 'inv', triage: { rca_required: true } as any });
  for (const who of [A('SUPERVISOR', 'inv'), A('ADMIN', 'adm')]) {
    const c = availableSteps(rca, who, { rcaRecords: [] }).find(o => o.def.id === 'complete_investigation')!;
    assert.equal(c.enabled, false, who.role); assert.match(c.reason!, /RCA/);
  }
  // an unknown status offers nothing
  assert.deepEqual(availableSteps(D({ status: 'Open' }), A('ADMIN', 'adm')), []);
  assert.equal(normalizeStage('closed'), 'closed'); assert.equal(normalizeStage('Closed'), null); assert.equal(normalizeStage(undefined), null);
});

// ─── steps ────────────────────────────────────────────────────────────────

interface Scenario { doc: IncidentDoc; actor: ReturnType<typeof A>; extra?: Record<string, unknown>; to: M.Stage }
const SCENARIOS: Record<M.StepId, Scenario> = {
  submit: { doc: D({ status: 'draft' }), actor: A('WORKER', 'w'), to: 'submitted' },
  start_review: { doc: D(), actor: A('HSE_OFFICER', 'rev'), to: 'under_review' },
  assign_investigation: { doc: D({ status: 'under_review' }), actor: A('HSE_OFFICER', 'rev'), extra: { fields: TRIAGE }, to: 'investigation' },
  reassign_investigator: { doc: D({ status: 'investigation', investigator_id: 'inv' }), actor: A('HSE_OFFICER', 'rev'), extra: { note: 'Moved to the night shift', fields: { investigator_id: 'inv2' } }, to: 'investigation' },
  complete_investigation: { doc: D({ status: 'investigation', investigator_id: 'inv' }), actor: A('SUPERVISOR', 'inv'), extra: { note: LONG_NOTE, fields: { root_cause: 'Human Error' } }, to: 'pending_closure' },
  send_back_investigation: { doc: D({ status: 'pending_closure' }), actor: A('HSE_MANAGER', 'app'), extra: { note: 'The cause is not established' }, to: 'investigation' },
  close: { doc: D({ status: 'pending_closure', investigation: { by: 'rec', summary: 'x' } }), actor: A('HSE_MANAGER', 'app'), extra: { note: 'Verified on site' }, to: 'closed' },
  file_record: { doc: D({ type: 'Positive Observation' }), actor: A('HSE_OFFICER', 'rev'), extra: { note: 'Good practice, shared at the toolbox talk' }, to: 'closed' },
  reopen: { doc: D({ status: 'closed' }), actor: A('HSE_MANAGER', 'app'), extra: { note: 'New evidence came in' }, to: 'investigation' },
  withdraw: { doc: D(), actor: A('WORKER', 'w'), extra: { note: 'Reported in error' }, to: 'cancelled' },
  cancel: { doc: D({ status: 'investigation' }), actor: A('HSE_MANAGER', 'app'), extra: { note: 'Duplicate of another report' }, to: 'cancelled' },
  add_note: { doc: D({ status: 'closed' }), actor: A('SUPERVISOR', 'x'), extra: { note: 'Photos filed with the contractor' }, to: 'closed' },
  acknowledge: { doc: D(), actor: A('SUPERVISOR', 'x'), to: 'submitted' },
};

test('steps: every step has a happy path, and its history entry has the right shape', () => {
  assert.deepEqual(Object.keys(SCENARIOS).sort(), [...STEP_IDS].sort(), 'a new step must come with a scenario');
  for (const step of STEP_IDS) {
    const s = SCENARIOS[step];
    const r = must(prepareTransition({ doc: s.doc, step, actor: s.actor, now: NOW, ...s.extra } as any));
    assert.equal(r.from, s.doc.status, step); assert.equal(r.to, s.to, step); assert.equal(r.override, false, step);
    assert.equal(r.log.action, step); assert.equal(r.log.from, r.from); assert.equal(r.log.stage, r.to);
    assert.equal(r.log.user_id, s.actor.id); assert.equal(r.log.user_name, s.actor.name); assert.equal(r.log.role, s.actor.role);
    assert.equal(r.log.timestamp, ISO);
    assert.deepEqual(Object.keys(r.log).filter(k => !(M.HISTORY_KEYS as readonly string[]).includes(k)), [], `${step}: only keys the rules accept`);
    const note = (s.extra?.note as string | undefined);
    assert.equal(r.log.note, note, `${step}: the note is recorded as written, or absent`);
    assert.equal('override' in r.log, false);
    assert.equal(r.record?.field, STEPS[step].record, `${step}: stamps its record`);
  }
});

test('steps: what each step records', () => {
  const t = must(prepareTransition({ doc: D({ status: 'under_review' }), step: 'assign_investigation', actor: A('HSE_OFFICER', 'rev'), now: NOW, fields: { classification: 'Moderate', actual_severity: 2, potential_severity: 3, investigator_id: ' inv ' } }));
  assert.deepEqual(t.patch, { classification: 'Moderate', investigator_id: 'inv' }, 'the investigator id is trimmed');
  assert.deepEqual(t.record, { field: 'triage', value: { by: 'rev', classification: 'Moderate', actual_severity: 2, potential_severity: 3, rca_required: false } });
  const major = must(prepareTransition({ doc: D({ status: 'under_review' }), step: 'assign_investigation', actor: A('HSE_OFFICER', 'rev'), now: NOW, fields: { classification: 'Major', actual_severity: 2, potential_severity: 2, investigator_id: 'inv' } }));
  assert.equal((major.record!.value as any).rca_required, true, 'Major needs an RCA whatever the severity');
  const potential = must(prepareTransition({ doc: D({ status: 'under_review' }), step: 'assign_investigation', actor: A('HSE_OFFICER', 'rev'), now: NOW, fields: { classification: 'Minor', actual_severity: 1, potential_severity: 4, investigator_id: 'inv' } }));
  assert.equal((potential.record!.value as any).rca_required, true, 'a potential severity of 4 needs an RCA');

  const re = must(prepareTransition({ doc: D({ status: 'investigation', investigator_id: 'inv' }), step: 'reassign_investigator', actor: A('HSE_MANAGER', 'app'), now: NOW, note: 'Moved to nights', fields: { investigator_id: 'inv2' } }));
  assert.deepEqual(re.patch, { investigator_id: 'inv2' });
  assert.deepEqual(re.log.changes, { investigator_id: { from: 'inv', to: 'inv2' } });

  const done = must(prepareTransition({ doc: D({ status: 'investigation', investigator_id: 'inv' }), step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), now: NOW, note: `  ${LONG_NOTE}  `, fields: { root_cause: 'Equipment Failure', rca_id: ' rca1 ' } }));
  assert.deepEqual(done.record, { field: 'investigation', value: { by: 'inv', summary: LONG_NOTE, rca_id: 'rca1' } }, 'the summary is the trimmed note');
  assert.deepEqual(done.patch, { root_cause: 'Equipment Failure' });
  const noRoot = must(prepareTransition({ doc: D({ status: 'investigation', investigator_id: 'inv' }), step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), now: NOW, note: LONG_NOTE, fields: { root_cause: '' } }));
  assert.deepEqual(noRoot.patch, {}); assert.deepEqual(noRoot.record!.value, { by: 'inv', summary: LONG_NOTE });

  const closed = must(prepareTransition({ doc: D({ status: 'pending_closure' }), step: 'close', actor: A('HSE_MANAGER', 'app'), now: NOW, note: ' Verified ' }));
  assert.deepEqual(closed.record, { field: 'closure', value: { by: 'app', note: 'Verified' } });
  const ack = must(prepareTransition({ doc: D({ acknowledgements: [{ user_id: 'a', acknowledged_at: 'x' }] }), step: 'acknowledge', actor: A('SUPERVISOR', 'b'), now: NOW }));
  assert.deepEqual(ack.patch, { acknowledgements: [{ user_id: 'a', acknowledged_at: 'x' }, { user_id: 'b', acknowledged_at: ISO }] }, 'appended after the others');
  assert.equal(ack.to, ack.from);
});

test('steps: an override is recorded with its justification, and only when it was needed', () => {
  const own = D({ status: 'pending_closure', reporter_id: 'adm' });
  assert.match(refusal(prepareTransition({ doc: own, step: 'close', actor: A('ADMIN', 'adm'), now: NOW, note: 'Closing it' })), /As an administrator you can override/);
  const o = must(prepareTransition({ doc: own, step: 'close', actor: A('ADMIN', 'adm'), now: NOW, note: 'Closing it', justification: '  Sole HSE person on site this week  ' }));
  assert.equal(o.override, true);
  assert.equal(o.log.override, true); assert.equal(o.log.justification, 'Sole HSE person on site this week');
  // a justification that was not needed is not recorded
  const plain = must(prepareTransition({ doc: D({ status: 'pending_closure' }), step: 'close', actor: A('HSE_MANAGER', 'app'), now: NOW, note: 'Verified', justification: 'not needed at all' }));
  assert.equal(plain.override, false); assert.equal('justification' in plain.log, false);
  // the soft gate: an approver needs a written justification, and it is flagged
  const open = { linkedActions: [{ status: 'OPEN' }] };
  const noWhy = refusal(prepareTransition({ doc: D({ status: 'pending_closure' }), step: 'close', actor: A('HSE_MANAGER', 'app'), now: NOW, note: 'Verified', context: open }));
  assert.match(noWhy, /1 linked action is not yet verified and closed\. Write a justification of at least 10 characters to pass this\./);
  const passed = must(prepareTransition({ doc: D({ status: 'pending_closure' }), step: 'close', actor: A('HSE_MANAGER', 'app'), now: NOW, note: 'Verified', context: open, justification: 'Action is tracked under ACT-2026-0004' }));
  assert.equal(passed.override, true); assert.equal(passed.log.justification, 'Action is tracked under ACT-2026-0004');
  // the hard gate cannot be passed in writing, by anyone
  const rca = D({ status: 'investigation', investigator_id: 'adm', triage: { rca_required: true } as any });
  const blocked = prepareTransition({ doc: rca, step: 'complete_investigation', actor: A('ADMIN', 'adm'), now: NOW, note: LONG_NOTE, justification: 'please let me through anyway', fields: { rca_id: 'x' }, context: { rcaRecords: [] } });
  assert.match(refusal(blocked), /root-cause analysis \(RCA\) is required/);
});

test('steps: everything that must refuse, refuses, with a reason a person can act on', () => {
  const go = (over: Record<string, any>) => prepareTransition({ doc: D(), step: 'start_review', actor: A('HSE_OFFICER', 'rev'), now: NOW, ...over } as any);
  assert.match(refusal(go({ step: 'nope' })), /Unknown step "nope"/);
  assert.equal(refusal(go({ doc: D({ number: undefined }) })), LEGACY_MESSAGE);
  assert.match(LEGACY_MESSAGE, /read-only until an administrator upgrades it/);
  assert.match(refusal(go({ doc: D({ status: 'Open' }) })), /unrecognised status \("Open"\)/);
  assert.match(refusal(go({ doc: D({ status: 'closed' }) })), /"Take for review" is not available while the report is closed\./);
  assert.match(refusal(go({ doc: D({ type: 'Positive Observation' }) })), /does not apply to a Positive Observation: file it for the record instead\./);
  assert.match(refusal(go({ step: 'file_record', note: 'ok then' })), /applies only to observations, not to a Near Miss\./);
  assert.match(refusal(go({ actor: A('WORKER', 'z') })), /Your role \(WORKER\) cannot take for review/);
  assert.match(refusal(go({ doc: D({ reporter_id: 'rev' }) })), /segregation of duties/);
  // notes
  assert.match(refusal(go({ doc: D({ status: 'investigation' }), step: 'cancel', actor: A('HSE_MANAGER', 'app') })), /A written note is required \(at least 5 characters\)\./);
  assert.match(refusal(go({ doc: D({ status: 'investigation' }), step: 'cancel', actor: A('HSE_MANAGER', 'app'), note: '  abcd  ' })), /at least 5 characters/);
  const inv = D({ status: 'investigation', investigator_id: 'inv' });
  assert.match(refusal(go({ doc: inv, step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), note: 'Short summary.' })), /Write the investigation summary: what happened and why \(at least 20 characters\)\./);
  assert.match(refusal(go({ doc: D({ status: 'investigation' }), step: 'cancel', actor: A('HSE_MANAGER', 'app'), note: 'x'.repeat(M.MAX.summary + 1) })), /The note is too long \(at most 4000 characters\)\./);
  // the actor rule comes before the note: a person who may not act is told so, not asked for a note
  assert.match(refusal(go({ doc: D({ status: 'investigation' }), step: 'cancel', actor: A('WORKER', 'z') })), /Your role/);

  const assign = (fields: Record<string, unknown>) => refusal(prepareTransition({ doc: D({ status: 'under_review' }), step: 'assign_investigation', actor: A('HSE_OFFICER', 'rev'), now: NOW, fields } as any));
  const ok = { classification: 'Moderate', actual_severity: 2, potential_severity: 3, investigator_id: 'inv' };
  assert.equal(assign({}), 'Choose a classification.');
  assert.equal(assign({ ...ok, classification: 'Huge' }), 'Choose a classification.');
  assert.match(assign({ ...ok, classification: 'To Be Determined' }), /Classify the report \(not "To Be Determined"\)/);
  for (const bad of [0, 6, 2.5, '2', null, undefined, NaN]) assert.equal(assign({ ...ok, actual_severity: bad }), 'Choose the actual severity (1 to 5).', `actual ${String(bad)}`);
  for (const bad of [0, 6, 3.5, '3', undefined]) assert.equal(assign({ ...ok, potential_severity: bad }), 'Choose the potential severity (1 to 5).', `potential ${String(bad)}`);
  assert.equal(assign({ ...ok, actual_severity: 4, potential_severity: 3 }), 'The potential severity cannot be lower than the actual severity.');
  assert.equal(assign({ ...ok, investigator_id: '   ' }), 'Choose who will investigate.');
  assert.equal(assign({ ...ok, investigator_id: undefined }), 'Choose who will investigate.');

  const reassign = (f: Record<string, unknown>) => refusal(prepareTransition({ doc: inv, step: 'reassign_investigator', actor: A('HSE_MANAGER', 'app'), now: NOW, note: 'because', fields: f } as any));
  assert.equal(reassign({}), 'Choose the new investigator.');
  assert.equal(reassign({ investigator_id: 'inv' }), 'That person is already the investigator.');

  const complete = (f: Record<string, unknown>, doc = inv) => refusal(prepareTransition({ doc, step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), now: NOW, note: LONG_NOTE, fields: f } as any));
  assert.equal(complete({ root_cause: 'Bad luck' }), 'Choose a valid root cause.');
  const needs = D({ status: 'investigation', investigator_id: 'inv', triage: { rca_required: true } as any });
  const withRca = { context: { rcaRecords: [{ id: 'rca1', report_id: 'r1' }] } };
  assert.match(refusal(prepareTransition({ doc: needs, step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), now: NOW, note: LONG_NOTE, ...withRca })), /Choose the root-cause analysis \(RCA\) this investigation relied on\./);
  assert.equal(must(prepareTransition({ doc: needs, step: 'complete_investigation', actor: A('SUPERVISOR', 'inv'), now: NOW, note: LONG_NOTE, fields: { rca_id: 'rca1' }, ...withRca })).ok, true);

  assert.match(refusal(prepareTransition({ doc: D({ acknowledgements: [{ user_id: 'x', acknowledged_at: 'y' }] }), step: 'acknowledge', actor: A('SUPERVISOR', 'x'), now: NOW })), /You have already acknowledged this report\./);
});

// ─── new reports ──────────────────────────────────────────────────────────

test('new report: a valid report passes, and only the fields the database accepts survive', () => {
  const v = must(validateNewReport({ ...content(), id: 'evil', status: 'closed', number: 'INC-1999-0001', reporter_id: 'someone-else', creator_id: 'x', history: [], org_id: 'org9', capa: [{ x: 1 }], upgraded: true, notes: null, location_extra: 1 }));
  assert.deepEqual(Object.keys(v.value).filter(k => !(M.CONTENT_KEYS as readonly string[]).includes(k)), []);
  for (const smuggled of ['id', 'status', 'number', 'reporter_id', 'creator_id', 'history', 'org_id', 'capa', 'upgraded']) assert.equal(smuggled in v.value, false, `${smuggled} cannot be set by the form`);
  assert.equal(validateNewReport({ ...content(), conditions: null }).ok, true);
  assert.equal('conditions' in must(validateNewReport({ ...content(), conditions: null })).value, false, 'null means absent');
});

test('new report: every problem is found, said in plain words, and said once', () => {
  const bad = (over: Record<string, unknown>, delKeys: string[] = []) => {
    const c: Record<string, unknown> = { ...content(), ...over };
    for (const k of delKeys) delete c[k];
    const r = validateNewReport(c);
    assert.equal(r.ok, false);
    return (r as any).problems as string[];
  };
  assert.deepEqual(bad({ type: 'Banana' }), ['Choose what kind of report this is.']);
  assert.deepEqual(bad({ type: undefined }, ['type']).slice(0, 1), ['Choose what kind of report this is.']);
  assert.deepEqual(bad({ project_id: '  ' }), ['A project must be selected.']);
  assert.deepEqual(bad({ description: '   ' }), ['The event description cannot be empty.']);
  assert.equal(validateNewReport({ ...content(), type: 'Leadership Event', description: '' }).ok, true, 'an observation may have no description');
  assert.equal(validateNewReport({ ...content(), type: 'Positive Observation', description: '   ' }).ok, true);
  assert.match(bad({ description: 'x'.repeat(M.MAX.description + 1) })[0], /The description is too long \(at most 8000 characters\)\./);
  assert.deepEqual(bad({ occurred_at: '' }), ['Say when it happened.']);
  assert.deepEqual(bad({ occurred_at: 5 }), ['Say when it happened.']);
  assert.deepEqual(bad({ occurred_at: 'x'.repeat(41) }), ['The date and time are not valid.']);
  for (const k of M.MAP_KEYS) assert.ok(bad({ [k]: 'a string' }).includes(`"${k}" is not valid.`), `${k} must be a map`);
  assert.ok(bad({ location: [] }).includes('"location" is not valid.'), 'a list is not a map');
  for (const k of [...M.PLAIN_LIST_KEYS, ...M.LIST_KEYS]) assert.ok(bad({ [k]: 'x' }).includes(`"${k}" is not valid.`), `${k} must be a list`);
  for (const k of M.LIST_KEYS) assert.ok(bad({ [k]: Array.from({ length: M.MAX.list + 1 }, () => 'x') }).includes(`Too many entries in "${k}" (at most 50).`), k);
  assert.equal(validateNewReport({ ...content(), evidence_urls: Array.from({ length: M.MAX.list }, () => 'u') }).ok, true, 'exactly the limit is fine');
  // required ones, and a report with several problems lists each once
  for (const k of M.CONTENT_REQUIRED.filter(k => k !== 'type')) assert.ok(bad({}, [k]).length >= 1, `${k} is required`);
  assert.ok(bad({}, ['details']).includes('"details" is missing.'));
  const many = bad({ type: 'Banana', project_id: '', description: '', occurred_at: '' });
  assert.equal(new Set(many).size, many.length, 'no duplicates');
  assert.ok(many.length >= 4);
});

test('new report: who may report', () => {
  for (const role of ALL_ROLES) assert.equal(canReport({ id: 'x', name: 'x', role }), role !== 'CLIENT_VIEWER', role);
  assert.equal(canReport({ id: 'x', name: 'x', role: '' }), false);
});

test('new report: what the real form submits for each of the 14 report types is accepted, by the engine and by the rules', () => {
  const w = newWorld();
  const clk: Clock = { now: T0 };
  assert.deepEqual([...M.REPORT_TYPES].length, 14);
  for (const type of M.REPORT_TYPES) {
    const data = formData(type, type === 'Leadership Event' || type === 'Positive Observation' ? { description: '' } : {});
    const v = validateNewReport(data);
    assert.equal(v.ok, true, `${type}: ${JSON.stringify(v)}`);
    const made = createReport(w, P.worker, clk, data);
    assert.ok(made.commit.ok === true, `${type}: the database refused it: ${(made.commit as any).why}`);
    clk.now += MIN;
  }
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 14, 'fourteen numbers, one each');
  // the same report through the inspection "convert a finding" path
  const finding = { type: 'Unsafe Condition', occurred_at: new Date(T0).toISOString(), description: 'Open edge on level 4', location: { text: 'Level 4' }, details: { severity: 'High' }, project_id: 'proj' };
  assert.equal(validateNewReport(finding).ok, true);
  assert.ok(createReport(w, P.worker, clk, finding).commit.ok === true);
  // an empty description on an incident type is refused before the database is asked
  assert.equal(validateNewReport(formData('Near Miss', { description: '' })).ok, false);
  // a copy of the form's fields must still be what the form has: every key is in the form's source
  const source = readFileSync(resolve(process.cwd(), 'src/components/ReportCreationModal.tsx'), 'utf8');
  for (const key of Object.keys(formData('Near Miss'))) assert.ok(source.includes(`${key}:`), `the form no longer has "${key}": update tests/helpers/incidentFixtures.ts`);
  for (const type of M.REPORT_TYPES) assert.ok(source.includes(`'${type}'`), `the form does not offer "${type}"`);
  assert.deepEqual(detailsFor('Leadership Event', 'Lena'), { event_type_code: 'TBD', leader_name: 'Lena', attendees_count: 0, key_observations: '' });
});

// ─── write plans ──────────────────────────────────────────────────────────

test('buildNewReport: the document and the counter that go together', () => {
  const who = { id: 'w', name: 'Worker One', role: 'WORKER' };
  const c = must(validateNewReport(content())).value;
  const { report, counter } = buildNewReport({ orgId: 'org1', actor: who, content: c, status: 'submitted', year: 2026, n: 7, now: NOW });
  assert.equal(report.number, 'INC-2026-0007'); assert.equal(report.report_year, 2026);
  assert.deepEqual(counter, { org_id: 'org1', year: 2026, value: 7 });
  assert.deepEqual([report.org_id, report.creator_id, report.reporter_id, report.status], ['org1', 'w', 'w', 'submitted']);
  assert.deepEqual(report.history, [{ action: 'create', from: 'submitted', stage: 'submitted', user_id: 'w', user_name: 'Worker One', role: 'WORKER', timestamp: ISO }]);
  assert.deepEqual(report.stage_times, { submitted: SERVER_TIME });
  assert.deepEqual([report.last_transition_at, report.updated_at], [SERVER_TIME, SERVER_TIME]);
  assert.deepEqual([report.capa, report.acknowledgements], [[], []]);
  assert.equal(report.reported_at, ISO, 'reported_at defaults to now');
  // a field the database does not know is never carried into the document, whatever the caller passes
  const rogue = buildNewReport({ orgId: 'org1', actor: who, content: { ...c, rogue_field: 'x', capa: [{ id: 'planted' }], acknowledgements: [{ user_id: 'fake' }] } as any, status: 'submitted', year: 2026, n: 8, now: NOW }).report;
  assert.equal('rogue_field' in rogue, false);
  assert.deepEqual([rogue.capa, rogue.acknowledgements], [[], []], 'nothing can be planted in the lists the system owns');
  for (const k of M.CREATE_REQUIRED) assert.ok(k in report, `${k} is present`);
  assert.deepEqual(Object.keys(report).filter(k => !(M.CREATE_KEYS as readonly string[]).includes(k)), []);
  // a report made as a draft; a name falls back to the id; content cannot overwrite the system's fields
  const d = buildNewReport({ orgId: 'org1', actor: { id: 'w', name: '', role: 'WORKER' }, content: { ...c, status: 'closed', number: 'X', reporter_id: 'evil', history: [], reported_at: '2026-01-01T00:00:00.000Z' }, status: 'draft', year: 2026, n: 1, now: NOW });
  assert.deepEqual([d.report.status, d.report.number, d.report.reporter_id, d.report.reported_at], ['draft', 'INC-2026-0001', 'w', '2026-01-01T00:00:00.000Z']);
  assert.equal((d.report.history as any[]).length, 1);
  assert.deepEqual([(d.report.history as any[])[0].user_name, (d.report.history as any[])[0].from], ['w', 'draft']);
  assert.deepEqual(d.report.stage_times, { draft: SERVER_TIME });
});

test('planTransitionWrite: the history grows by one, times are the database\'s, and the input is not touched', () => {
  const first = { action: 'create', from: 'submitted', stage: 'submitted', user_id: 'w', user_name: 'w', role: 'WORKER', timestamp: ISO };
  const doc = D({ history: [first] });
  const snapshot = JSON.stringify(doc);
  const r = must(prepareTransition({ doc, step: 'start_review', actor: A('HSE_OFFICER', 'rev'), now: NOW }));
  const { update } = planTransitionWrite(doc, r);
  assert.equal(JSON.stringify(doc), snapshot, 'the input is not mutated');
  assert.deepEqual(update.history, [first, r.log]);
  assert.equal(update.status, 'under_review');
  assert.deepEqual(update['stage_times.under_review'], SERVER_TIME);
  assert.deepEqual([update.last_transition_at, update.updated_at], [SERVER_TIME, SERVER_TIME]);
  assert.equal('triage' in update, false);
  // a step that leaves the stage alone leaves status and stage times alone
  const note = planTransitionWrite(doc, must(prepareTransition({ doc, step: 'add_note', actor: A('SUPERVISOR', 'x'), now: NOW, note: 'Photos filed' }))).update;
  assert.equal('status' in note, false); assert.deepEqual(Object.keys(note).filter(k => k.startsWith('stage_times')), []);
  // a record gets the database's time; plain patches are merged in
  const triage = planTransitionWrite(D({ status: 'under_review', history: [first] }), must(prepareTransition({ doc: D({ status: 'under_review' }), step: 'assign_investigation', actor: A('HSE_OFFICER', 'rev'), now: NOW, fields: TRIAGE }))).update;
  assert.deepEqual(triage.triage, { by: 'rev', classification: 'Moderate', actual_severity: 2, potential_severity: 3, rca_required: false, at: SERVER_TIME });
  assert.deepEqual([triage.classification, triage.investigator_id, triage.status], ['Moderate', 'creator', 'investigation']);
  // a report with no history yet (never happens for a numbered report) does not crash the plan
  assert.deepEqual(planTransitionWrite({ ...doc, history: undefined } as any, r).update.history, [r.log]);
});

// ─── who is told ──────────────────────────────────────────────────────────

const U = (id: string, role: string, over: Partial<NotifyUser> = {}): NotifyUser => ({ id, org_id: 'org1', role, name: id, project_ids: ['proj'], status: 'active', ...over });
const USERS: NotifyUser[] = [
  U('w', 'WORKER'), U('inv', 'SUPERVISOR'), U('inv2', 'SUPERVISOR'), U('adm', 'ADMIN', { project_ids: [] }),
  U('m1', 'HSE_MANAGER'), U('m2', 'HSE_MANAGER', { project_ids: ['other'] }), U('m3', 'HSE_MANAGER', { status: 'inactive' }), U('m4', 'HSE_MANAGER', { org_id: 'org2' }),
];
const REPORT = { id: 'r1', org_id: 'org1', project_id: 'proj', number: 'INC-2026-0001', type: 'Near Miss', reporter_id: 'w', investigator_id: 'inv' };
const told = (step: NotifyStep, o: Record<string, unknown> = {}) =>
  planNotifications({ report: REPORT, step, to: 'submitted', actorId: 'someone', users: USERS, ...o } as any).map(n => n.user_id).sort();

test('who is told: each step reaches the right people and nobody else', () => {
  assert.deepEqual(told('create'), ['m1'], 'only active HSE managers of the project, in the organisation');
  assert.deepEqual(told('submit'), ['m1']);
  assert.deepEqual(told('start_review'), ['w']);
  assert.deepEqual(told('assign_investigation'), ['inv', 'w']);
  assert.deepEqual(told('reassign_investigator', { prevInvestigatorId: 'inv2' }), ['inv', 'inv2']);
  assert.deepEqual(told('complete_investigation'), ['m1']);
  assert.deepEqual(told('send_back_investigation'), ['inv']);
  assert.deepEqual(told('close'), ['inv', 'w']);
  assert.deepEqual(told('file_record'), ['w']);
  assert.deepEqual(told('reopen'), ['inv', 'm1', 'w']);
  assert.deepEqual(told('withdraw'), ['m1']);
  assert.deepEqual(told('cancel'), ['inv', 'w']);
  assert.deepEqual(told('add_note'), ['inv', 'w']);
  assert.deepEqual(told('acknowledge'), []);
  // never the person who did it
  assert.deepEqual(told('close', { actorId: 'w' }), ['inv']);
  assert.deepEqual(told('create', { actorId: 'm1' }), []);
  // the investigator who is also the reporter is told once
  assert.deepEqual(planNotifications({ report: { ...REPORT, investigator_id: 'w' }, step: 'close', to: 'closed', actorId: 'x', users: USERS }).map(n => n.user_id), ['w']);
  // an old investigator who is the new one, or is the actor, is not told about being replaced
  assert.deepEqual(told('reassign_investigator', { prevInvestigatorId: 'inv' }), ['inv']);
  assert.deepEqual(told('reassign_investigator', { prevInvestigatorId: 'inv2', actorId: 'inv2' }), ['inv']);
  // people of another organisation, or inactive, are never told even when named
  assert.deepEqual(planNotifications({ report: { ...REPORT, reporter_id: 'm4' }, step: 'start_review', to: 'under_review', actorId: 'x', users: USERS }), []);
  assert.deepEqual(planNotifications({ report: { ...REPORT, reporter_id: 'm3' }, step: 'start_review', to: 'under_review', actorId: 'x', users: USERS }), []);
  // a report with no project reaches every active HSE manager of the organisation
  assert.deepEqual(planNotifications({ report: { ...REPORT, project_id: undefined }, step: 'create', to: 'submitted', actorId: 'x', users: USERS }).map(n => n.user_id).sort(), ['m1', 'm2']);
  // no more than 25 people
  const crowd = Array.from({ length: 40 }, (_, i) => U(`mgr${i}`, 'HSE_MANAGER'));
  assert.equal(planNotifications({ report: REPORT, step: 'create', to: 'submitted', actorId: 'x', users: crowd }).length, 25);
});

test('who is told: what the message says, and that every notification is the shape the database accepts', () => {
  const one = (step: NotifyStep, o: Record<string, unknown> = {}) => planNotifications({ report: REPORT, step, to: 'submitted', actorId: 'someone', users: USERS, ...o } as any);
  const created = one('create')[0];
  assert.equal(created.message, 'INC-2026-0001 (Near Miss) was reported.');
  assert.equal(created.title, 'INC-2026-0001 · Near Miss');
  assert.deepEqual([created.type, created.severity, created.link_page, created.link_id, created.org_id], ['incident_submitted', 'warning', 'reports', 'r1', 'org1']);
  const closed = one('close').find(n => n.user_id === 'w')!;
  assert.deepEqual([closed.message, closed.severity, closed.type], ['INC-2026-0001 (Near Miss) was closed.', 'success', 'system']);
  assert.equal(one('assign_investigation')[0].type, 'incident_assigned');
  assert.equal(one('start_review')[0].severity, 'info');
  for (const s of ['reopen', 'cancel', 'send_back_investigation', 'submit'] as NotifyStep[]) assert.equal(one(s)[0].severity, 'warning', s);
  // reasons are added where they matter, and cut to 140 characters
  const note = 'Because the first cause was never found. ' + 'x'.repeat(200);
  const reopened = one('reopen', { note })[0];
  assert.ok(reopened.message.includes(' Reason: Because the first cause was never found. '));
  assert.ok(reopened.message.length <= 'INC-2026-0001 (Near Miss) was reopened. Reason: '.length + 140);
  assert.equal(one('close', { note: 'Verified' })[0].message, 'INC-2026-0001 (Near Miss) was closed.', 'a closing note is not repeated in the alert');
  // the replaced investigator is told in different words
  const swap = planNotifications({ report: REPORT, step: 'reassign_investigator', to: 'investigation', actorId: 'x', users: USERS, note: 'Night shift', prevInvestigatorId: 'inv2' });
  assert.equal(swap.find(n => n.user_id === 'inv2')!.message, 'INC-2026-0001 (Near Miss) was reassigned to another investigator. Reason: Night shift');
  assert.equal(swap.find(n => n.user_id === 'inv')!.message, 'INC-2026-0001 (Near Miss) has a new investigator. Reason: Night shift');
  // a report with no number or type still reads sensibly, and links only when it has an id
  const bare = planNotifications({ report: { org_id: 'org1', reporter_id: 'w' }, step: 'start_review', to: 'under_review', actorId: 'x', users: USERS })[0];
  assert.deepEqual([bare.message, bare.title, 'link_id' in bare], ['A report is now being reviewed by HSE.', 'Incident report', false]);
  // every notification builds into a document with only known keys and all the required ones
  for (const step of Object.keys(M.NOTIFY) as NotifyStep[]) for (const n of one(step, { note: 'A reason' })) {
    const doc = buildNotification(n, NOW);
    assert.deepEqual(Object.keys(doc).filter(k => !(NOTIFICATION_KEYS as readonly string[]).includes(k)), [], step);
    for (const k of NOTIFICATION_REQUIRED) assert.ok(k in doc, `${step}: ${k}`);
    assert.equal(doc.org_id, 'org1'); assert.equal(doc.read, false);
  }
});

// ─── the guided wizard ────────────────────────────────────────────────────

test('wizard: the guided answers become a proper report', () => {
  const answers = {
    incident_type: 'Lost Time Injury', project_id: ' proj ', incident_date: '2026-11-10', incident_time: '14:05', location: 'Block B', specific_location: 'Stair 2',
    description: '  A worker slipped on the stairs.  ', contributing_factors: 'Wet floor', immediate_action: 'Stopped work', first_aid: 'Ice pack', severity: '3',
    reporter_name: 'Rana', reporter_role: 'Supervisor', injured_person: 'Omar', injury_type: 'Sprain', body_part: 'Ankle', witnesses: 'Two workers',
    area_isolated: true, management_notified: true, notification_time: '14:20', regulator_notification: false,
  };
  const c = wizardToContent(answers);
  assert.equal(c.type, 'Lost Time Injury (LTI)'); assert.equal(c.project_id, 'proj');
  assert.equal(c.occurred_at, '2026-11-10T14:05');
  assert.deepEqual(c.location, { text: 'Block B', specific_area: 'Stair 2' });
  assert.equal(c.description, 'A worker slipped on the stairs.'); assert.equal(c.conditions, 'Wet floor');
  assert.equal(c.immediate_actions, 'Stopped work\nFirst aid: Ice pack');
  assert.deepEqual(c.risk_pre_control, { severity: 3, likelihood: 1 });
  const d = c.details as Record<string, unknown>;
  assert.deepEqual([d.source, d.reported_incident_type, d.injured_person, d.body_part, d.area_isolated, d.regulator_notification, d.likelihood_assessed], ['guided wizard', 'Lost Time Injury', 'Omar', 'Ankle', true, false, false]);
  assert.equal(validateNewReport(c).ok, true);
  // every incident type the wizard offers maps to a type the system knows
  const types = ['Near Miss', 'First Aid Case', 'Medical Treatment Case', 'Lost Time Injury', 'Fatality', 'Property Damage', 'Environmental Incident', 'Unsafe Act', 'Unsafe Condition', 'Fire / Explosion', 'Chemical Spill', 'Vehicle Accident'];
  for (const t of types) assert.ok((M.REPORT_TYPES as readonly string[]).includes(wizardToContent({ incident_type: t }).type as string), t);
  assert.equal(wizardToContent({ incident_type: 'Something new' }).type, 'Incident');
  assert.equal(wizardToContent({}).type, 'Incident');
  assert.equal(wizardToContent({ incident_type: 'Fatality' }).type, 'Accident');
  // severity is clamped to the 1 to 5 scale; a bad value is 1
  for (const [given, want] of [[0, 1], [9, 5], ['x', 1], ['3', 3], [undefined, 1], [-2, 1], ['5', 5]] as const) assert.equal((wizardToContent({ severity: given }).risk_pre_control as any).severity, want, String(given));
  // defaults: midnight, today's date, no first aid line
  const bare = wizardToContent({ incident_type: 'Near Miss', project_id: 'proj', description: 'x' });
  assert.match(String(bare.occurred_at), /^\d{4}-\d{2}-\d{2}T00:00$/);
  assert.equal(bare.immediate_actions, '');
  assert.equal(wizardToContent({ immediate_action: '', first_aid: 'Plaster' }).immediate_actions, 'First aid: Plaster');
  // what is missing is caught by the same validation as the form
  const r = validateNewReport(wizardToContent({ incident_type: 'Near Miss', project_id: '', description: '' }));
  assert.equal(r.ok, false);
  assert.deepEqual((r as any).problems, ['A project must be selected.', 'The event description cannot be empty.']);
});

// ─── the generated documentation ──────────────────────────────────────────

test('docs: docs/INCIDENTS_SYSTEM.md is what the model and the rules generate', () => {
  const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const want = buildIncidentsDoc(M, extractBlock(rules, 'INCIDENTS') ?? '') + '\n';
  const have = readFileSync(resolve(process.cwd(), 'docs/INCIDENTS_SYSTEM.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(have, want, 'docs/INCIDENTS_SYSTEM.md is out of date: run npm run gen:docs');
  for (const d of Object.values(STEPS)) assert.ok(want.includes(`| ${d.label} |`), `${d.label} is documented`);
  for (const s of STAGES) assert.ok(want.includes(`(\`${s}\`)`), `${s} is documented`);
  assert.ok(want.includes('## Defaults to confirm'));
  assert.ok(want.includes(`severity is ${M.RCA_SEVERITY_THRESHOLD} or more`), 'the RCA default is stated');
  assert.ok(want.includes('ENFORCED HERE') && want.includes('NOT ENFORCED'), 'what the database does and does not enforce');
  assert.ok(!/@[a-z0-9-]+\.[a-z]/i.test(want), 'no email address in the documentation');
});

// ─── private injury details ───────────────────────────────────────────────

test('private injury: the model says which fields, the form and the wizard use only those, and nothing personal is left behind', () => {
  assert.equal(M.PRIVATE_COLLECTION, 'report_private');
  assert.deepEqual([...M.PRIVATE_DOC_KEYS].sort(), ['injury', 'org_id', 'project_id', 'report_id', 'reporter_id']);
  assert.equal(M.MAX.injury, 500);
  assert.ok(M.INJURY_TYPES.every(t => (M.REPORT_TYPES as readonly string[]).includes(t)));
  // every field the form puts in an injury report's details is private; no other type's details carry any
  for (const type of M.REPORT_TYPES) {
    const keys = Object.keys(detailsFor(type));
    const priv = keys.filter(k => (M.PRIVATE_DETAIL_KEYS as readonly string[]).includes(k));
    if (M.INJURY_TYPES.includes(type)) assert.deepEqual([...keys].sort(), [...priv].sort(), `${type}: all of its details are injury details`);
    else assert.deepEqual(priv, [], `${type}: no injury details`);
  }
  // the wizard's injury answers are private too
  const wiz = wizardToContent({ incident_type: 'Lost Time Injury', project_id: 'proj', description: 'x', injured_person: 'Omar', injury_type: 'Sprain', body_part: 'Ankle' }).details as Record<string, unknown>;
  const split = splitPrivate({ details: wiz });
  assert.deepEqual(Object.keys(split.injury!).sort(), ['body_part', 'injured_person', 'injury_type']);
  assert.deepEqual(Object.keys(split.content.details as object).filter(k => ['injured_person', 'injury_type', 'body_part'].includes(k)), []);
  assert.deepEqual([...M.PRIVATE_READER_ROLES], [...M.HSE_STAFF]);
});

test('private injury: splitting a report', () => {
  const full = { type: 'Lost Time Injury (LTI)', description: 'x', details: { ...detailsFor('Lost Time Injury (LTI)'), person_name: 'Omar', extra_note: 'stays' } };
  const before = JSON.stringify(full);
  const { content: rest, injury } = splitPrivate(full);
  assert.equal(JSON.stringify(full), before, 'the input is not changed');
  assert.deepEqual(rest.details, { extra_note: 'stays' });
  assert.deepEqual(injury, { person_name: 'Omar', designation: '', nature_of_injury: 'Other', body_part_affected: '', treatment_given: '' }, 'empty values count: the document exists for every report with an injury section');
  assert.equal(rest.type, 'Lost Time Injury (LTI)');
  const near = { details: { potential_consequence: 'x' } };
  assert.deepEqual(splitPrivate(near), { content: near, injury: null });
  assert.deepEqual(splitPrivate({ type: 'x' } as any), { content: { type: 'x' }, injury: null });
  assert.equal(splitPrivate({ details: 'not a map' } as any).injury, null);
  assert.equal(splitPrivate({ details: ['a'] } as any).injury, null);
  // null values are dropped; if that leaves nothing there is no private document, and the report is clean
  const nulls = splitPrivate({ details: { person_name: null, designation: undefined, keep: 1 } } as any);
  assert.equal(nulls.injury, null); assert.deepEqual(nulls.content.details, { keep: 1 });
  // non-text values become text (validation refuses them earlier; this only keeps the split total)
  assert.deepEqual(splitPrivate({ details: { designation: 5 } } as any).injury, { designation: '5' });
});

test('private injury: the document, who may read it, and how the fields are shown', () => {
  const inj = { person_name: 'Omar' };
  const doc = buildPrivateDoc({ orgId: 'org1', projectId: 'proj', reportId: 'r1', reporterId: 'w', injury: inj });
  assert.deepEqual(doc, { org_id: 'org1', project_id: 'proj', report_id: 'r1', reporter_id: 'w', injury: { person_name: 'Omar' } });
  assert.deepEqual(Object.keys(doc).sort(), [...M.PRIVATE_DOC_KEYS].sort());
  assert.notEqual(doc.injury, inj, 'a copy');

  const report = { reporter_id: 'w', investigator_id: 'inv' };
  for (const role of ALL_ROLES) {
    const hse = (M.HSE_STAFF as readonly string[]).includes(role);
    assert.equal(canSeeInjury(report, { id: 'x', role }), hse, `${role} who is nobody to the report`);
    assert.equal(canSeeInjury(report, { id: 'w', role }), true, `${role} who reported it`);
    assert.equal(canSeeInjury(report, { id: 'inv', role }), true, `${role} who investigates it`);
  }
  assert.equal(canSeeInjury(report, null), false); assert.equal(canSeeInjury(report, undefined), false);
  assert.equal(canSeeInjury({}, { id: '', role: 'WORKER' }), false, 'an empty id matches nothing');
  assert.equal(canSeeInjury({ reporter_id: '' }, { id: '', role: 'WORKER' }), false);

  const rows = (o: any) => injuryRows(o).map(r => [r.label, r.value]);
  assert.deepEqual(rows({ person_name: ' Omar ', designation: 'Rigger', nature_of_injury: 'Sprain', body_part_affected: 'Ankle', treatment_given: 'Ice' }),
    [['Injured person', 'Omar'], ['Designation', 'Rigger'], ['Nature of injury', 'Sprain'], ['Body part affected', 'Ankle'], ['Treatment given', 'Ice']]);
  assert.deepEqual(rows({ injured_person: 'Lena', injury_type: 'Cut', body_part: 'Hand' }), [['Injured person', 'Lena'], ['Nature of injury', 'Cut'], ['Body part affected', 'Hand']], 'the wizard\'s names show the same way');
  assert.deepEqual(injuryRows({ person_name: 'Omar', injured_person: 'Other' }).map(r => r.value), ['Omar'], 'the form\'s name wins');
  assert.deepEqual(rows({ person_name: '  ', designation: 5, nature_of_injury: null, other: 'x' }), [], 'empty, non-text and unknown fields are not shown');
  assert.deepEqual(rows(null), []); assert.deepEqual(rows(undefined), []);
});

test('new report: injury values must be short text', () => {
  const problems = (details: Record<string, unknown>) => { const r = validateNewReport({ ...content(), type: 'Lost Time Injury (LTI)', details }); return r.ok ? [] : (r as any).problems; };
  assert.deepEqual(problems({ person_name: 'Omar' }), []);
  assert.deepEqual(problems({ person_name: 5 }), ['The injury detail "person name" must be text of at most 500 characters.']);
  assert.deepEqual(problems({ body_part: 'x'.repeat(M.MAX.injury + 1) }), ['The injury detail "body part" must be text of at most 500 characters.']);
  assert.deepEqual(problems({ designation: 'x'.repeat(M.MAX.injury) }), [], 'exactly the limit');
  assert.deepEqual(problems({ person_name: null }), [], 'null is nothing');
  assert.deepEqual(problems({ other: 5 }), [], 'only injury fields are held to this');
});
