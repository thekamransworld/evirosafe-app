// The workflow engine for incident reports. Pure: no Firebase, no clock, no DOM.
//
//   checkActor         may THIS person perform THIS step on THIS report?
//   gatesFor           the checks a step must pass (some can be overridden in writing by an approver)
//   availableSteps     what to show on screen, with the reason for each "no"
//   prepareTransition  validate everything and compute the exact patch and history entry to write
//   validateNewReport  clean and check a new report
//
// The service layer writes the result atomically and the database stamps server time.

import {
  APPROVERS, CLASSIFICATIONS, CONTENT_KEYS, CONTENT_REQUIRED, LIST_KEYS, MAP_KEYS, MAX, PLAIN_LIST_KEYS, MIN_JUSTIFICATION_CHARS,
  MIN_REASON_CHARS, NON_INCIDENT_TYPES, OVERRIDERS, PRIVATE_DETAIL_KEYS, REPORT_TYPES, ROOT_CAUSES, SEVERITY_MAX, SEVERITY_MIN,
  STAFF, STAGES, STAGE_LABEL, STEPS, rcaRequired, stepAppliesToType, targetStage,
  type RecordName, type Stage, type StepDef, type StepId,
} from './model';

export interface ActorLike { id: string; name: string; role: string }

export interface LogEntry {
  action: string;
  from: Stage;
  stage: Stage;
  user_id: string;
  user_name: string;
  role: string;
  timestamp: string;
  note?: string;
  override?: boolean;
  justification?: string;
  changes?: Record<string, { from: unknown; to: unknown }>;
}

export interface TriageRecord { by: string; at?: unknown; classification: string; actual_severity: number; potential_severity: number; rca_required: boolean }
export interface InvestigationRecord { by: string; at?: unknown; summary: string; rca_id?: string }
export interface ClosureRecord { by: string; at?: unknown; note?: string }

export interface IncidentDoc {
  id: string;
  org_id: string;
  project_id: string;
  /** Present on every report made by the new system; absent on old ones until an administrator upgrades them. */
  number?: string;
  report_year?: number;
  type: string;
  status: string;
  reporter_id: string;
  creator_id?: string;
  description?: string;
  classification?: string;
  root_cause?: string;
  investigator_id?: string;
  triage?: TriageRecord;
  investigation?: InvestigationRecord;
  closure?: ClosureRecord;
  acknowledgements?: Array<{ user_id: string; acknowledged_at: string }>;
  history?: LogEntry[];
  stage_times?: Record<string, unknown>;
  last_transition_at?: unknown;
  updated_at?: unknown;
  upgraded?: boolean;
  [k: string]: unknown;
}

export const normalizeStage = (s: unknown): Stage | null =>
  typeof s === 'string' && (STAGES as readonly string[]).includes(s) ? (s as Stage) : null;

export const isNonIncident = (type: string): boolean => (NON_INCIDENT_TYPES as readonly string[]).includes(type);

export const LEGACY_MESSAGE =
  'This report was made before the new incident system. It is read-only until an administrator upgrades it (the upgrade keeps everything in it and gives it a number).';

// ─── Actor rules ──────────────────────────────────────────────────────────

export type ActorCheck =
  | { ok: true; override: boolean }
  | { ok: false; reason: string; overridable?: boolean };

const isReporter = (d: IncidentDoc, a: ActorLike) => !!a.id && a.id === d.reporter_id;
const isInvestigator = (d: IncidentDoc, a: ActorLike) => !!a.id && a.id === d.investigator_id;
const isRecorder = (d: IncidentDoc, a: ActorLike) => !!a.id && a.id === d.investigation?.by;
const has = (list: readonly string[], v: string) => list.includes(v);

export function checkActor(def: StepDef, doc: IncidentDoc, actor: ActorLike, justification?: string): ActorCheck {
  if (!has(def.roles, actor.role)) {
    const who = def.roles.length <= 4 ? def.roles.join(', ').replace(/_/g, ' ').toLowerCase() : 'site staff';
    return { ok: false, reason: `Your role (${actor.role || 'unknown'}) cannot ${def.label.toLowerCase()}. Allowed: ${who}.` };
  }
  if (def.actor === 'any') return { ok: true, override: false };

  let violated = false;
  let reason = '';
  if (def.actor === 'reporter') {
    violated = !isReporter(doc, actor);
    reason = 'Only the person who reported it can do this.';
  } else if (def.actor === 'reviewer') {
    violated = isReporter(doc, actor);
    reason = 'You reported this, so someone else must review it (segregation of duties).';
  } else if (def.actor === 'investigator') {
    violated = !isInvestigator(doc, actor) && !has(APPROVERS, actor.role);
    reason = doc.investigator_id ? 'Only the assigned investigator, or an approver, can do this.' : 'No investigator is assigned yet.';
  } else if (def.actor === 'closer') {
    const reporter = isReporter(doc, actor);
    violated = reporter || isRecorder(doc, actor);
    reason = reporter
      ? 'You reported this, so someone else must close it (segregation of duties).'
      : 'You recorded the investigation, so someone else must close it (segregation of duties).';
  }
  if (!violated) return { ok: true, override: false };

  if (!has(OVERRIDERS, actor.role)) return { ok: false, reason };
  if (String(justification ?? '').trim().length >= MIN_JUSTIFICATION_CHARS) return { ok: true, override: true };
  return { ok: false, reason: `${reason} As an administrator you can override this with a written justification.`, overridable: true };
}

// ─── Gates ────────────────────────────────────────────────────────────────

export interface GateContext {
  /** Actions linked to this report (source = this incident), any stage. */
  linkedActions?: Array<{ status: string }>;
  /** RCA records in the organisation; the ones with report_id = this report count. */
  rcaRecords?: Array<{ id: string; report_id: string }>;
}

export interface Gate {
  id: string;
  label: string;
  ok: boolean;
  reason?: string;
  /** An approver can pass it with a written justification. Otherwise it is a hard requirement. */
  overridable: boolean;
}

export function gatesFor(step: StepId, doc: IncidentDoc, ctx: GateContext = {}): Gate[] {
  const gates: Gate[] = [];
  if (step === 'close') {
    const open = (ctx.linkedActions ?? []).filter(a => a.status !== 'CLOSED' && a.status !== 'CANCELLED').length;
    gates.push({
      id: 'actions_verified', label: 'Every linked action is verified and closed', ok: open === 0, overridable: true,
      ...(open ? { reason: `${open} linked action${open === 1 ? ' is' : 's are'} not yet verified and closed.` } : {}),
    });
  }
  if (step === 'complete_investigation' && doc.triage?.rca_required) {
    const mine = (ctx.rcaRecords ?? []).filter(r => r.report_id === doc.id);
    gates.push({
      id: 'rca_linked', label: 'A root-cause analysis is linked', ok: mine.length > 0, overridable: false,
      ...(mine.length ? {} : { reason: 'The severity is above the threshold, so a root-cause analysis (RCA) is required. Start one from "Investigate (RCA)" first.' }),
    });
  }
  return gates;
}

// ─── Available steps ──────────────────────────────────────────────────────

export interface StepOption {
  def: StepDef;
  enabled: boolean;
  reason?: string;
  /** The step can be taken, but only with a written justification (a segregation override or an approver's gate override). */
  needsOverride?: boolean;
  gates: Gate[];
}

export function availableSteps(doc: IncidentDoc, actor: ActorLike, ctx: GateContext = {}): StepOption[] {
  const stage = normalizeStage(doc.status);
  if (!stage) return [];
  const out: StepOption[] = [];
  for (const def of Object.values(STEPS)) {
    if (!def.from.includes(stage) || !stepAppliesToType(def, doc.type)) continue;
    const gates = gatesFor(def.id, doc, ctx);
    const who = checkActor(def, doc, actor);
    const hard = gates.find(g => !g.ok && !g.overridable);
    const soft = gates.filter(g => !g.ok && g.overridable);
    // A segregation rule an administrator may set aside in writing leaves the step available, behind a justification
    // (the same as the approver's pass on a soft gate below); anyone else is simply locked out, with the reason.
    if (who.ok === false) { out.push({ def, enabled: who.overridable === true, reason: who.reason, needsOverride: who.overridable, gates }); continue; }
    if (hard) { out.push({ def, enabled: false, reason: hard.reason, gates }); continue; }
    if (soft.length) {
      if (has(APPROVERS, actor.role)) out.push({ def, enabled: true, needsOverride: true, reason: soft.map(g => g.reason).join(' '), gates });
      else out.push({ def, enabled: false, reason: soft.map(g => g.reason).join(' ') + ' An approver can pass this with a written justification.', gates });
      continue;
    }
    out.push({ def, enabled: true, gates });
  }
  return out;
}

// ─── Transition ───────────────────────────────────────────────────────────

export interface StepFields {
  classification?: string;
  actual_severity?: number;
  potential_severity?: number;
  investigator_id?: string;
  root_cause?: string;
  rca_id?: string;
}

export interface TransitionInput {
  doc: IncidentDoc;
  step: StepId;
  actor: ActorLike;
  now: number;
  note?: string;
  justification?: string;
  fields?: StepFields;
  context?: GateContext;
}

export type TransitionResult =
  | {
      ok: true;
      from: Stage;
      to: Stage;
      /** Plain field changes (classification, investigator_id, root_cause). */
      patch: Record<string, unknown>;
      /** The signed record this step stamps; the write plan adds server time. */
      record?: { field: RecordName; value: Record<string, unknown> };
      log: LogEntry;
      override: boolean;
    }
  | { ok: false; reason: string };

const iso = (ms: number) => new Date(ms).toISOString();
const fail = (reason: string): TransitionResult => ({ ok: false, reason });
const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : NaN);

export function prepareTransition(input: TransitionInput): TransitionResult {
  const { doc, step, actor, now } = input;
  const def = STEPS[step];
  if (!def) return fail(`Unknown step "${step}".`);
  if (!doc.number) return fail(LEGACY_MESSAGE);

  const from = normalizeStage(doc.status);
  if (!from) return fail(`This report has an unrecognised status ("${doc.status}") and cannot be progressed.`);
  if (!def.from.includes(from)) return fail(`"${def.label}" is not available while the report is ${STAGE_LABEL[from].toLowerCase()}.`);
  if (!stepAppliesToType(def, doc.type)) {
    return fail(isNonIncident(doc.type) ? `"${def.label}" does not apply to a ${doc.type}: file it for the record instead.` : `"${def.label}" applies only to observations, not to a ${doc.type}.`);
  }

  const note = String(input.note ?? '').trim();
  const justification = String(input.justification ?? '').trim();

  const who = checkActor(def, doc, actor, justification);
  if (who.ok === false) return fail(who.reason);
  let override = who.override;

  // gates: a hard one blocks; an overridable one needs an approver's written justification
  for (const g of gatesFor(step, doc, input.context)) {
    if (g.ok) continue;
    if (!g.overridable) return fail(g.reason ?? g.label);
    if (!has(APPROVERS, actor.role)) return fail(`${g.reason} An approver can pass this with a written justification.`);
    if (justification.length < MIN_JUSTIFICATION_CHARS) return fail(`${g.reason} Write a justification of at least ${MIN_JUSTIFICATION_CHARS} characters to pass this.`);
    override = true;
  }

  const minNote = def.minNote ?? MIN_REASON_CHARS;
  if (def.reason && note.length < minNote) {
    return fail(step === 'complete_investigation'
      ? `Write the investigation summary: what happened and why (at least ${minNote} characters).`
      : `A written note is required (at least ${minNote} characters).`);
  }
  if (note.length > MAX.summary) return fail(`The note is too long (at most ${MAX.summary} characters).`);

  const f = input.fields ?? {};
  const to = targetStage(def, from);
  const patch: Record<string, unknown> = {};
  let changes: LogEntry['changes'];
  let record: { field: RecordName; value: Record<string, unknown> } | undefined;

  if (step === 'assign_investigation') {
    const actual = int(f.actual_severity), potential = int(f.potential_severity);
    if (!(CLASSIFICATIONS as readonly string[]).includes(String(f.classification))) return fail('Choose a classification.');
    if (f.classification === 'To Be Determined') return fail('Classify the report (not "To Be Determined") before it goes to investigation.');
    if (!(actual >= SEVERITY_MIN && actual <= SEVERITY_MAX)) return fail('Choose the actual severity (1 to 5).');
    if (!(potential >= SEVERITY_MIN && potential <= SEVERITY_MAX)) return fail('Choose the potential severity (1 to 5).');
    if (potential < actual) return fail('The potential severity cannot be lower than the actual severity.');
    const inv = String(f.investigator_id ?? '').trim();
    if (!inv) return fail('Choose who will investigate.');
    patch.classification = f.classification;
    patch.investigator_id = inv;
    record = { field: 'triage', value: { by: actor.id, classification: f.classification, actual_severity: actual, potential_severity: potential, rca_required: rcaRequired(actual, potential, String(f.classification)) } };
  } else if (step === 'reassign_investigator') {
    const inv = String(f.investigator_id ?? '').trim();
    if (!inv) return fail('Choose the new investigator.');
    if (inv === doc.investigator_id) return fail('That person is already the investigator.');
    patch.investigator_id = inv;
    changes = { investigator_id: { from: doc.investigator_id ?? '', to: inv } };
  } else if (step === 'complete_investigation') {
    if (f.root_cause !== undefined && f.root_cause !== '' && !(ROOT_CAUSES as readonly string[]).includes(String(f.root_cause))) return fail('Choose a valid root cause.');
    const value: Record<string, unknown> = { by: actor.id, summary: note };
    if (doc.triage?.rca_required) {
      const rid = String(f.rca_id ?? '').trim();
      if (!rid) return fail('Choose the root-cause analysis (RCA) this investigation relied on.');
      value.rca_id = rid;
    } else if (f.rca_id) value.rca_id = String(f.rca_id).trim();
    if (f.root_cause) patch.root_cause = f.root_cause;
    record = { field: 'investigation', value };
  } else if (step === 'acknowledge') {
    const acks = Array.isArray(doc.acknowledgements) ? (doc.acknowledgements as Array<{ user_id: string }>) : [];
    if (acks.some(a => a.user_id === actor.id)) return fail('You have already acknowledged this report.');
    patch.acknowledgements = [...acks, { user_id: actor.id, acknowledged_at: iso(now) }];
  } else if (step === 'close' || step === 'file_record') {
    record = { field: 'closure', value: { by: actor.id, note } };
  }

  const log: LogEntry = {
    action: step, from, stage: to,
    user_id: actor.id, user_name: actor.name || actor.id, role: actor.role, timestamp: iso(now),
    ...(note ? { note } : {}),
    ...(override ? { override: true, justification } : {}),
    ...(changes ? { changes } : {}),
  };
  return { ok: true, from, to, patch, ...(record ? { record } : {}), log, override };
}

// ─── New reports ──────────────────────────────────────────────────────────

export const canReport = (actor: ActorLike): boolean => has(STAFF, actor.role);

export type ValidatedNew = { ok: true; value: Record<string, unknown> } | { ok: false; problems: string[] };

/** Keeps only the fields the database accepts and checks them. The same limits are in the database rules. */
export function validateNewReport(raw: Record<string, any>): ValidatedNew {
  const problems: string[] = [];
  const value: Record<string, unknown> = {};
  for (const k of CONTENT_KEYS) if (raw[k] !== undefined && raw[k] !== null) value[k] = raw[k];

  const type = String(value.type ?? '');
  if (!(REPORT_TYPES as readonly string[]).includes(type)) problems.push('Choose what kind of report this is.');
  if (!String(value.project_id ?? '').trim()) problems.push('A project must be selected.');
  const description = String(value.description ?? '');
  if (!description.trim() && !isNonIncident(type)) problems.push('The event description cannot be empty.');
  if (description.length > MAX.description) problems.push(`The description is too long (at most ${MAX.description} characters).`);
  if (typeof value.occurred_at !== 'string' || !value.occurred_at) problems.push('Say when it happened.');
  else if (value.occurred_at.length > 40) problems.push('The date and time are not valid.');
  for (const k of MAP_KEYS) if (value[k] !== undefined && (typeof value[k] !== 'object' || Array.isArray(value[k]))) problems.push(`"${k}" is not valid.`);
  for (const k of PLAIN_LIST_KEYS) if (value[k] !== undefined && !Array.isArray(value[k])) problems.push(`"${k}" is not valid.`);
  for (const k of LIST_KEYS) {
    if (value[k] === undefined) continue;
    if (!Array.isArray(value[k])) problems.push(`"${k}" is not valid.`);
    else if ((value[k] as unknown[]).length > MAX.list) problems.push(`Too many entries in "${k}" (at most ${MAX.list}).`);
  }
  // Injury details go into a private document, as short text.
  const details = value.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    for (const k of PRIVATE_DETAIL_KEYS) {
      const v = (details as Record<string, unknown>)[k];
      if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > MAX.injury)) problems.push(`The injury detail "${k.replace(/_/g, ' ')}" must be text of at most ${MAX.injury} characters.`);
    }
  }
  for (const k of CONTENT_REQUIRED) if (value[k] === undefined) problems.push(`"${k}" is missing.`);

  if (problems.length) return { ok: false, problems: Array.from(new Set(problems)) };
  return { ok: true, value };
}
