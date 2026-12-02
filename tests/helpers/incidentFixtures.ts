// Fixtures for the incident tests: a valid new report, and helpers that make a report or take a step the way the app
// does (engine decision -> write plan -> sentinels resolved -> committed against the generated rules).
import type { World } from './rulesSim';
import { P, resolver, T0, DAY, H, MIN, newWorld, type Person } from './ptwFixtures';
import { buildNewReport, planTransitionWrite } from '../../src/lib/incidents/writes';
import { buildPrivateDoc, splitPrivate } from '../../src/lib/incidents/private';
import { prepareTransition, validateNewReport, type GateContext, type StepFields } from '../../src/lib/incidents/engine';
import type { Stage, StepId } from '../../src/lib/incidents/model';
import { applyUpdate, resolveSentinels } from '../../src/lib/shared/writes';

export { P, resolver, T0, DAY, H, MIN, newWorld };
export type { Person };
export interface Clock { now: number }

export const ALL_ROLES = [
  'ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CLIENT_VIEWER', 'CUSTOM_SITE_LEAD',
] as const;

export const content = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'Near Miss',
  project_id: 'proj',
  occurred_at: '2026-11-10T08:30',
  location: { text: 'Level 3 east stairwell', specific_area: 'Stair landing' },
  description: 'A scaffold board slipped while it was being carried up.',
  evidence_urls: [],
  risk_pre_control: { severity: 3, likelihood: 3 },
  work_related: true,
  impacted_party: ['Contractor'],
  conditions: 'Dry, good light',
  immediate_actions: 'Area cordoned off',
  further_corrective_action_required: false,
  details: { type: 'near_miss', potential_severity: 'Moderate' },
  distribution: { recipients: [] },
  witnesses: [],
  timeline: [],
  ...over,
});

export const actor = (p: Person) => ({ id: p.id, name: p.name, role: p.role });
let seq = 0;

/** Creates a report exactly as the service does: the counter and the report in ONE commit. */
export function createReport(
  w: World, who: Person, clk: Clock, over: Record<string, unknown> = {},
  tweak?: (report: Record<string, any>, counter: Record<string, any>) => void,
  status: 'draft' | 'submitted' = 'submitted',
  tweakPrivate?: (priv: Record<string, any>) => void,
) {
  const year = new Date(clk.now).getUTCFullYear();
  const counterPath = `/counters/inc_${who.org}_${year}`;
  const existing = w.docs[counterPath];
  const n = (existing ? existing.value : 0) + 1;
  const checked = validateNewReport(content(over));
  if (checked.ok === false) throw new Error('fixture: ' + checked.problems.join(' '));
  const split = splitPrivate(checked.value);
  const built = buildNewReport({ orgId: who.org, actor: actor(who), content: split.content, status, year, n, now: clk.now });
  const report = built.report as Record<string, any>;
  const counter = { ...built.counter } as Record<string, any>;
  tweak?.(report, counter);
  const id = `r${++seq}`;
  // injury details travel in a private document of their own, written in the same batch
  const privateDoc: Record<string, any> | null = split.injury
    ? buildPrivateDoc({ orgId: who.org, projectId: String(split.content.project_id), reportId: id, reporterId: who.id, injury: split.injury })
    : null;
  if (privateDoc) tweakPrivate?.(privateDoc);
  const ops = [
    existing ? { kind: 'update' as const, path: counterPath, data: { ...existing, ...counter } } : { kind: 'set' as const, path: counterPath, data: counter },
    { kind: 'set' as const, path: `/reports/${id}`, data: resolveSentinels(report, resolver(clk.now)) },
    ...(privateDoc ? [{ kind: 'set' as const, path: `/report_private/${id}`, data: privateDoc }] : []),
  ];
  return { id, counterPath, privatePath: `/report_private/${id}`, hasPrivate: !!privateDoc, commit: w.commit(who.uid, ops, clk.now) };
}

export interface StepOpts {
  note?: string;
  justification?: string;
  fields?: StepFields;
  context?: GateContext;
  tweak?: (after: Record<string, any>) => void;
}

export const TRIAGE: StepFields = { classification: 'Moderate', actual_severity: 2, potential_severity: 3, investigator_id: 'creator' };
export const SUMMARY = 'The board was not tied off; the carrier lost grip on the stairs.';

/** Takes a step through the engine and commits the plan. `engine.ok === false` means the app would not even try. */
export function stepReport(w: World, who: Person, id: string, step: StepId, clk: Clock, o: StepOpts = {}) {
  const before = w.docs[`/reports/${id}`];
  const r = prepareTransition({
    doc: { ...before, id }, step, actor: actor(who), now: clk.now,
    note: o.note ?? 'Noted and checked on site', justification: o.justification, fields: o.fields, context: o.context,
  });
  if (r.ok === false) return { engine: r, commit: null as null };
  const plan = planTransitionWrite({ ...before, id }, r);
  const after = applyUpdate(before, plan.update, resolver(clk.now)) as Record<string, any>;
  o.tweak?.(after);
  return { engine: r, commit: w.commit(who.uid, [{ kind: 'update', path: `/reports/${id}`, data: after }], clk.now) };
}

/** A world with one report in a given stage, made by walking the real route so every field is genuine. */
export function reportInStage(stage: Stage, over: Record<string, unknown> = {}) {
  const w = newWorld();
  const clk: Clock = { now: T0 };
  const c = createReport(w, P.worker, clk, over, undefined, stage === 'draft' ? 'draft' : 'submitted');
  if (c.commit.ok !== true) throw new Error('fixture: create refused: ' + (c.commit as any).why);
  const go = (who: Person, step: StepId, o: StepOpts = {}) => {
    clk.now += 10 * MIN;
    const r = stepReport(w, who, c.id, step, clk, o);
    if (!r.commit || r.commit.ok !== true) throw new Error(`fixture: ${step} refused: ${r.commit ? (r.commit as any).why : (r.engine as any).reason}`);
  };
  const order: Stage[] = ['draft', 'submitted', 'under_review', 'investigation', 'pending_closure', 'closed'];
  const at = order.indexOf(stage);
  if (stage === 'cancelled') go(P.approver, 'cancel');
  if (at >= 2) go(P.reviewer, 'start_review');
  if (at >= 3) go(P.reviewer, 'assign_investigation', { fields: TRIAGE });
  if (at >= 4) go(P.creator, 'complete_investigation', { note: SUMMARY });
  if (at >= 5) go(P.approver, 'close');
  return { w, clk, id: c.id, go };
}

// ─── what the report form submits ─────────────────────────────────────────

/** The details the form (ReportCreationModal) picks for each report type; a copy of what handleTypeSelect does. */
export function detailsFor(type: string, leaderName = 'Worker One'): Record<string, unknown> {
  if (['First Aid Case (FAC)', 'Medical Treatment Case (MTC)', 'Lost Time Injury (LTI)', 'Restricted Work Case (RWC)', 'Accident', 'Incident'].includes(type)) {
    return { person_name: '', designation: '', nature_of_injury: 'Other', body_part_affected: '', treatment_given: '' };
  }
  if (['Property / Asset Damage', 'Fire Event', 'Environmental Incident'].includes(type)) return { property_damage_details: '', environmental_impact: null };
  if (type === 'Near Miss') return { potential_consequence: '' };
  if (type === 'Unsafe Act') return { act_category: 'PPE Non-Compliance', coaching_given: false, coaching_notes: '' };
  if (['Leadership Event', 'Positive Observation'].includes(type)) return { event_type_code: 'TBD', leader_name: leaderName, attendees_count: 0, key_observations: '' };
  return { condition_category: 'Housekeeping', temporary_control_applied: '' };
}

/**
 * What the report form hands to handleCreateReport for a given type: a copy of its initial state with the details it
 * picks for that type. (tests/incidents.lib.test.ts checks that every key here still appears in the form's source.)
 */
export function formData(type: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    project_id: 'proj',
    type,
    occurred_at: '2026-11-14T10:30',
    location: { text: 'Level 3 east stairwell', specific_area: '' },
    description: 'A scaffold board slipped while it was being carried up.',
    evidence_urls: [],
    risk_pre_control: { severity: 1, likelihood: 1 },
    work_related: true,
    impacted_party: [],
    conditions: '',
    immediate_actions: '',
    further_corrective_action_required: false,
    details: detailsFor(type),
    distribution: { user_ids: [], additional_recipients: [], send_alert_on_submit: true, notify_on_update: true },
    identification: { was_fire: false, was_injury: false, was_environment: false },
    classification_codes: [],
    ai_evidence_summary: '',
    ai_suggested_evidence: [],
    witnesses: [],
    timeline: [],
    ...over,
  };
}
