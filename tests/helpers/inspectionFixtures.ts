// Fixtures for the inspections rules tests: the generated INSPECTIONS rules (and the three counters) on top of every
// other generated section, people, a valid new record, and helpers that make a record or take a step the way the
// service will (engine decision -> write plan -> sentinels resolved -> committed against the generated rules).
// The INSPECTIONS block is not in firestore.rules yet (it goes in at go-live), so it is built here from the model.
import { World } from './rulesSim';
import { allRules } from './allRules';
import { mk, resolver, T0, DAY, H, MIN } from './ptwFixtures';
// @ts-ignore (plain .mjs, no types)
import { buildCommonRules } from '../../scripts/rules-lib.mjs';
// @ts-ignore
import { buildInspectionsRules } from '../../scripts/inspections-rules-lib.mjs';
import * as ptw from '../../src/lib/ptw/model';
import * as actions from '../../src/lib/actions/model';
import * as incidents from '../../src/lib/incidents/model';
import * as inspections from '../../src/lib/inspections/model';
import * as roles from '../../src/lib/shared/roles';
import * as notifications from '../../src/lib/shared/notifications';
import { prepareTransition, scoreInspection, validateNewInspection, validateSave, type StepFields } from '../../src/lib/inspections/engine';
import { buildNewInspection, planSaveWrite, planTransitionWrite } from '../../src/lib/inspections/writes';
import { counterDocId, type Kind, type StepId } from '../../src/lib/inspections/model';
import { applyUpdate, resolveSentinels } from '../../src/lib/shared/writes';
import { Ts } from './rulesSim';

export { resolver, T0, DAY, H, MIN, mk };
export interface Clock { now: number }
export type Person = ReturnType<typeof mk>;

// ─── the rules: every generated section, with the three new counters, and the INSPECTIONS block ────────────

const common = buildCommonRules({ roles, notifications }, [ptw.COUNTER, actions.COUNTER, incidents.COUNTER, ...inspections.COUNTERS]);
const others = allRules.blocks.filter(b => b.key !== 'COMMON');
const insp = buildInspectionsRules(inspections);
export const inspRules = {
  functions: [common.functions, ...others.map(b => b.functions), insp.functions].join('\n'),
  matches: [...common.matches, ...others.flatMap(b => b.matches), ...insp.matches] as any[],
  text: insp.text as string,
  block: insp as { functions: string; matches: any[]; text: string },
};

// ─── people ────────────────────────────────────────────────────────────────

export const ROLES = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD', 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
export const PEOPLE = {
  planner: mk('planner', 'HSE_OFFICER'),
  conductor: mk('conductor', 'SUPERVISOR'),
  reviewer: mk('rev', 'HSE_OFFICER'),
  approver: mk('app', 'HSE_MANAGER'),
  admin: mk('adm', 'ADMIN'),
  orgAdmin: mk('oadm', 'ORG_ADMIN'),
  worker: mk('w', 'WORKER'),
  viewer: mk('v', 'CLIENT_VIEWER'),
  outsider: mk('o', 'HSE_MANAGER', 'org2', ['proj']),
  otherProj: mk('op', 'HSE_OFFICER', 'org1', ['other']),
};

export function worldWith(persons: Person[]): World {
  const w = new World(inspRules.functions, inspRules.matches);
  for (const p of persons) w.pointer(p.uid, { docId: p.id, org_id: p.org, role: p.role, project_ids: p.projects });
  return w;
}
export const newInspWorld = (): World => worldWith(Object.values(PEOPLE));

export const actorOf = (p: Person) => ({ id: p.id, name: p.name, role: p.role });

// ─── a valid new record ────────────────────────────────────────────────────

export const ITEMS = [
  { id: 'i1', text: 'Walkways are clear' },
  { id: 'i2', text: 'Guardrails are in place' },
  { id: 'i3', text: 'Fire extinguisher is tagged' },
];
export const answersOf = (value: string): Record<string, { value: string }> => {
  const o: Record<string, { value: string }> = {};
  for (const i of ITEMS) o[i.id] = { value };
  return o;
};
export const content = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'inspection', title: 'Level 2 walk', project_id: 'proj', items: ITEMS, due_date: '2026-11-20', conductor_id: 'conductor',
  scope: 'Whole floor', location: { text: 'Level 2' }, template: { id: 'cl_1', title: 'General', version: 1 }, ...over,
});

let seq = 0;

/** Creates a record exactly as the service will: the counter and the record in ONE commit. */
export function createInspection(
  w: World, who: Person, clk: Clock, over: Record<string, unknown> = {}, status: 'scheduled' | 'in_progress' = 'scheduled',
  tweak?: (rec: Record<string, any>, counter: Record<string, any>) => void,
  validate = true,
) {
  const kind = (over.kind ?? 'inspection') as Kind;
  const year = new Date(clk.now).getUTCFullYear();
  const counterPath = `/counters/${counterDocId(kind, who.org, year)}`;
  const existing = w.docs[counterPath];
  const n = (existing ? existing.value : 0) + 1;
  let cleaned: Record<string, unknown> = content(over);
  if (validate) {
    const checked = validateNewInspection(cleaned, status, actorOf(who));
    if (checked.ok === false) throw new Error('fixture: ' + checked.problems.join(' '));
    cleaned = checked.value;
  }
  const built = buildNewInspection({ orgId: who.org, actor: actorOf(who), content: cleaned, status, year, n, now: clk.now });
  const record = built.inspection as Record<string, any>;
  const { docId: _docId, ...counterData } = built.counter;
  const counter = counterData as Record<string, any>;
  tweak?.(record, counter);
  const id = `i${++seq}`;
  const omit = !!(counter as any).__omit;
  const cPath = (counter as any).__path ?? counterPath;
  const { __omit: _o, __path: _p, ...counterOut } = counter as any;
  const ops = [
    ...(omit ? [] : [cPath !== counterPath || !existing ? { kind: 'set' as const, path: cPath, data: counterOut } : { kind: 'update' as const, path: cPath, data: { ...existing, ...counterOut } }]),
    { kind: 'set' as const, path: `/inspections/${id}`, data: resolveSentinels(record, resolver(clk.now)) },
  ];
  return { id, counterPath, commit: w.commit(who.uid, ops, clk.now) };
}

export interface StepOpts {
  note?: string;
  justification?: string;
  fields?: StepFields;
  links?: Record<string, { action_id: string; action_ref: string }>;
  tweak?: (after: Record<string, any>) => void;
}

/** Takes a step through the engine and commits the plan. `engine.ok === false` means the app would not even try. */
export function stepInspection(w: World, who: Person, id: string, step: StepId, clk: Clock, o: StepOpts = {}) {
  const before = w.docs[`/inspections/${id}`];
  const r = prepareTransition({
    doc: { ...before, id }, step, actor: actorOf(who), now: clk.now,
    note: o.note ?? 'Noted and checked on site', justification: o.justification, fields: o.fields,
  });
  if (r.ok === false) return { engine: r, commit: null as null };
  const plan = planTransitionWrite({ ...before, id }, r, o.links);
  const after = applyUpdate(before, plan.update, resolver(clk.now)) as Record<string, any>;
  o.tweak?.(after);
  return { engine: r, commit: w.commit(who.uid, [{ kind: 'update', path: `/inspections/${id}`, data: after }], clk.now) };
}

/** The conductor saves answers and findings, through the engine's validation and the save plan. */
export function saveInspection(w: World, who: Person, id: string, next: { answers?: any; findings?: any }, clk: Clock, tweak?: (after: Record<string, any>) => void) {
  const before = w.docs[`/inspections/${id}`];
  const v = validateSave({ ...before, id }, actorOf(who), next);
  if (v.ok === false) return { engine: v, commit: null as null };
  const plan = planSaveWrite({ ...before, id }, v);
  if (!plan.changed) return { engine: v, commit: null as null };
  const after = applyUpdate(before, plan.update, resolver(clk.now)) as Record<string, any>;
  tweak?.(after);
  return { engine: v, commit: w.commit(who.uid, [{ kind: 'update', path: `/inspections/${id}`, data: after }], clk.now) };
}

// ─── attempts that the app would not make (the engine refuses) but a forging client could ─────────────────

/** What an honest client would write for this step if it ignored the engine's refusal: the same shape, signed as itself. */
export function forgedResult(before: Record<string, any>, step: StepId, who: Person, now: number, o: StepOpts = {}) {
  const def = inspections.STEPS[step];
  const from = before.status;
  const to = def.to === 'SAME' ? from : def.to;
  const isConductor = before.conductor_id === who.id;
  const violated = def.actor === 'conductor' ? !isConductor : def.actor === 'reviewer' ? isConductor : false;
  const note = (o.note ?? 'Noted and checked on site').trim();
  const override = !!o.justification && ['ADMIN', 'ORG_ADMIN'].includes(who.role) && violated;
  const patch: Record<string, unknown> = {};
  if (step === 'reassign') patch.conductor_id = o.fields?.conductor_id;
  if (step === 'submit' || step === 'complete') patch.score = { ...scoreInspection(before.items ?? [], before.answers) };
  const record = def.record ? { field: def.record, value: { by: who.id, ...(note ? { note } : {}) } } : undefined;
  const log: Record<string, unknown> = {
    action: step, from, stage: to, user_id: who.id, user_name: who.name, role: who.role, timestamp: new Date(now).toISOString(),
    ...(note ? { note } : {}),
    ...(override ? { override: true, justification: o.justification } : {}),
    ...(step === 'reassign' ? { changes: { conductor_id: { from: before.conductor_id, to: o.fields?.conductor_id } } } : {}),
  };
  return { ok: true as const, from, to, patch, ...(record ? { record } : {}), log, override, actions: [] as any[] };
}

/** The engine's own plan when it accepts the step, an honest-looking forgery when it refuses; committed either way. */
export function attemptStep(w: World, who: Person, id: string, step: StepId, clk: Clock, o: StepOpts = {}) {
  const before = w.docs[`/inspections/${id}`];
  const r = prepareTransition({
    doc: { ...before, id }, step, actor: actorOf(who), now: clk.now,
    note: o.note ?? 'Noted and checked on site', justification: o.justification, fields: o.fields,
  });
  const result: any = r.ok === true ? r : forgedResult(before, step, who, clk.now, o);
  const plan = planTransitionWrite({ ...before, id }, result, o.links);
  const after = applyUpdate(before, plan.update, resolver(clk.now)) as Record<string, any>;
  o.tweak?.(after);
  return { engineOk: r.ok === true, engine: r, commit: w.commit(who.uid, [{ kind: 'update', path: `/inspections/${id}`, data: after }], clk.now) };
}

// ─── records at a given stage ──────────────────────────────────────────────

/** Every role as the conductor of a record, and as somebody else, for the exhaustive tests. */
export const person = (role: string, rel: 'conductor' | 'other'): Person =>
  ({ uid: `uid-${rel}-${role}`, id: rel, name: 'Someone', role, org: 'org1', projects: ['proj'] } as Person);
export function worldAllRoles(): World {
  const w = newInspWorld();
  for (const role of ROLES) for (const rel of ['conductor', 'other'] as const) {
    const p = person(role, rel);
    w.pointer(p.uid, { docId: p.id, org_id: p.org, role: p.role, project_ids: p.projects });
  }
  return w;
}

export const SCORE_PASS = { items: 3, unanswered: 0, passed: 3, partial: 0, failed: 0, na: 0, scored: 3, earned: 3, percent: 100 };

/** A valid record at a stage, written straight into a world (no route walked), for tests that try one step on it. */
export function docAt(kind: string, stage: string, ready = true): Record<string, any> {
  const ts = new Ts(T0);
  const d: Record<string, any> = {
    org_id: 'org1', project_id: 'proj', kind, title: 'Level 2 walk', number: `${inspections.NUMBER_PREFIX[kind as Kind]}-2026-0001`,
    inspection_year: 2026, status: stage, creator_id: 'planner', conductor_id: 'conductor', items: ITEMS,
    answers: ready ? answersOf('pass') : {}, findings: [], due_date: '2026-11-20',
    history: [{ action: 'create', from: stage, stage, user_id: 'planner', user_name: 'Someone', role: 'HSE_OFFICER', timestamp: 'x' }],
    stage_times: { [stage]: ts }, last_transition_at: ts, created_at: ts, updated_at: ts,
  };
  if (stage === 'submitted') { d.submission = { by: 'conductor', at: ts }; d.score = { ...SCORE_PASS }; }
  if (stage === 'closed') { d.closure = { by: 'app', at: ts }; d.score = { ...SCORE_PASS }; }
  return d;
}

/** A record taken to a stage by legitimate steps, in a fresh world: the starting point of the forgery tests. */
export function recordAt(stage: 'scheduled' | 'in_progress' | 'submitted' | 'closed' | 'cancelled', kind: Kind = 'inspection') {
  const w = newInspWorld();
  const clk: Clock = { now: T0 };
  const quick = kind === 'quick';
  const maker = quick ? PEOPLE.conductor : PEOPLE.planner;
  const made = createInspection(w, maker, clk, quick ? { kind, due_date: undefined, conductor_id: undefined } : { kind }, quick ? 'in_progress' : 'scheduled');
  if (!made.commit.ok) throw new Error('fixture: create refused: ' + (made.commit as any).why);
  const id = made.id;
  const go = (who: Person, step: StepId, o: StepOpts = {}) => {
    clk.now += H;
    const r = stepInspection(w, who, id, step, clk, o);
    if (!r.commit || !r.commit.ok) throw new Error(`fixture: ${step} refused: ${r.commit ? (r.commit as any).why : (r.engine as any).reason}`);
  };
  const answer = () => {
    clk.now += H;
    const r = saveInspection(w, PEOPLE.conductor, id, { answers: answersOf('pass') }, clk);
    if (!r.commit || !r.commit.ok) throw new Error('fixture: save refused: ' + (r.commit ? (r.commit as any).why : (r.engine as any).reason));
  };
  if (stage === 'cancelled') go(PEOPLE.approver, 'cancel', { note: 'the plan changed' });
  else if (quick) {
    if (stage === 'closed') { answer(); go(PEOPLE.conductor, 'complete'); }
  } else {
    if (stage !== 'scheduled') { go(PEOPLE.conductor, 'start'); answer(); }
    if (stage === 'submitted' || stage === 'closed') go(PEOPLE.conductor, 'submit');
    if (stage === 'closed') go(PEOPLE.approver, 'close');
  }
  clk.now += H;
  return { w, id, clk, path: `/inspections/${id}` };
}
