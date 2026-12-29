// The pure logic of inspections, audits and quick checks: who may do a step, what must be true before it, what a
// score is, whether a finding is complete, whether something is overdue. No Firebase, no React and no clock:
// everything a test or a screen needs is passed in. The table it follows is model.ts.

import {
  ACTION_RAISERS, ANSWERS, FINDING_ANSWERS, MAX, MIN_FINDING_CHARS, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, RISKS,
  SCORE_DECIMALS, SCORE_WEIGHT, STAGES, STEPS, STEP_GATES, TO_DO_STAGES, GATES, kindOf, rolesFor, stepAppliesToKind,
  type GateId, type Kind, type Stage, type StepDef, type StepId, type Tone,
} from './model';
import {
  ANSWERABLE_STAGES, CONDUCTORS, CONTENT_KEYS, CREATE_STAGES, KINDS, KIND_LABEL, STAGE_LABEL, article, articleCap, targetStage, type RecordName,
} from './model';

export interface ActorLike { id: string; name: string; role: string }

export interface TemplateItem { id: string; text: string; section?: string; ref?: string }
export interface AnswerRec { value: string; note?: string }
export interface EvidenceRef { url: string; name?: string }
export interface Finding {
  id: string;
  /** The checklist item it is about; a finding without one is a general observation. */
  item_id?: string;
  description: string;
  risk: string;
  owner_id: string;
  /** YYYY-MM-DD */
  due_date: string;
  evidence?: EvidenceRef[];
  /** Set when the finding has become an action. */
  action_id?: string;
  action_ref?: string;
}

export interface InspectionDoc {
  id?: string;
  kind?: string;
  status?: string;
  number?: string;
  conductor_id?: string;
  creator_id?: string;
  /** Set when the record was made from an old one by the upgrade (scripts/upgrade-inspections.mjs). */
  legacy_id?: string;
  /** The old audit number, kept by the upgrade; shown in search. */
  legacy_number?: string;
  location?: { text?: string };
  scope?: string;
  /** The checklist as it was when the inspection was made (a copy: later edits of the template never change it). */
  items?: TemplateItem[];
  answers?: Record<string, AnswerRec>;
  findings?: Finding[];
  /** YYYY-MM-DD: the day it is due. */
  due_date?: string;
  submission?: { by: string; at?: unknown; note?: string };
  closure?: { by: string; at?: unknown; note?: string };
  org_id?: string;
  project_id?: string;
  title?: string;
  inspection_year?: number;
  score?: Record<string, unknown>;
  history?: LogEntry[];
}

export const normalizeStage = (s: unknown): Stage | null =>
  (STAGES as readonly string[]).includes(String(s)) ? (s as Stage) : null;

export const LEGACY_MESSAGE =
  'This record was made before the new inspection system and has not been upgraded yet, so it cannot be changed here.';

const has = (list: readonly string[], v: string) => list.includes(v);
const isConductor = (d: InspectionDoc, a: ActorLike) => !!a.id && a.id === d.conductor_id;

// ─── Actor rules ──────────────────────────────────────────────────────────

export type ActorCheck =
  | { ok: true; override: boolean }
  | { ok: false; reason: string; overridable?: boolean };

export function checkActor(def: StepDef, doc: InspectionDoc, actor: ActorLike, justification?: string): ActorCheck {
  const roles = rolesFor(def, kindOf(doc));
  if (!has(roles, actor.role)) {
    const who = roles.length <= 4 ? roles.join(', ').replace(/_/g, ' ').toLowerCase() : 'site staff';
    return { ok: false, reason: `Your role (${actor.role || 'unknown'}) cannot ${def.label.toLowerCase()}. Allowed: ${who}.` };
  }
  if (def.actor === 'any') return { ok: true, override: false };

  let violated = false;
  let reason = '';
  if (def.actor === 'conductor') {
    violated = !isConductor(doc, actor);
    reason = doc.conductor_id ? 'Only the assigned conductor can do this.' : 'No conductor is assigned yet.';
  } else if (def.actor === 'reviewer') {
    violated = isConductor(doc, actor);
    reason = 'You conducted this, so someone else must review it (segregation of duties).';
  }
  if (!violated) return { ok: true, override: false };

  if (!has(OVERRIDERS, actor.role)) return { ok: false, reason };
  if (String(justification ?? '').trim().length >= MIN_JUSTIFICATION_CHARS) return { ok: true, override: true };
  return { ok: false, reason: `${reason} As an administrator you can override this with a written justification.`, overridable: true };
}

// ─── Dates ────────────────────────────────────────────────────────────────

/** A real calendar day written YYYY-MM-DD (no clock, no time zone). */
export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Overdue is worked out, never stored: still to do and due before today. `today` is the caller's own YYYY-MM-DD, so the
 * answer does not depend on the machine's time zone.
 */
export function isOverdue(doc: InspectionDoc, today: string): boolean {
  const stage = normalizeStage(doc.status);
  if (!stage || !(TO_DO_STAGES as readonly string[]).includes(stage)) return false;
  return isIsoDate(doc.due_date) && isIsoDate(today) && doc.due_date < today;
}

// ─── Answers, findings, score ─────────────────────────────────────────────

const answerOf = (doc: InspectionDoc, itemId: string): string | null => {
  const v = doc.answers?.[itemId]?.value;
  return (ANSWERS as readonly string[]).includes(String(v)) ? String(v) : null;
};

/** The ids of the checklist items that have no valid answer. */
export const unansweredItems = (doc: InspectionDoc): string[] =>
  (doc.items ?? []).filter(i => answerOf(doc, i.id) === null).map(i => i.id);

/** The ids of the items answered fail or partial that have no finding. */
export const itemsNeedingFindings = (doc: InspectionDoc): string[] =>
  (doc.items ?? [])
    .filter(i => (FINDING_ANSWERS as readonly string[]).includes(String(answerOf(doc, i.id))))
    .filter(i => !(doc.findings ?? []).some(f => f.item_id === i.id))
    .map(i => i.id);

/** What is wrong with a finding; an empty list means it is complete. */
export function findingProblems(f: Finding, itemIds?: readonly string[]): string[] {
  const out: string[] = [];
  if (String(f?.description ?? '').trim().length < MIN_FINDING_CHARS) out.push(`The description needs at least ${MIN_FINDING_CHARS} characters.`);
  if (!(RISKS as readonly string[]).includes(String(f?.risk))) out.push(`The risk must be one of ${RISKS.join(', ')}.`);
  if (!String(f?.owner_id ?? '').trim()) out.push('Nobody is responsible for it yet.');
  if (!isIsoDate(f?.due_date)) out.push('The due date must be a real date.');
  if (f?.item_id !== undefined && itemIds && !itemIds.includes(f.item_id)) out.push('It refers to an item that is not in this checklist.');
  const ev = f?.evidence ?? [];
  if (ev.length > MAX.evidence) out.push(`At most ${MAX.evidence} pieces of evidence.`);
  if (ev.some(e => typeof e?.url !== 'string' || !e.url.startsWith('https://') || e.url.length > MAX.url)) out.push('Evidence must be an https link.');
  return out;
}

/** The findings that have not become actions yet. */
export const findingsNeedingActions = (doc: InspectionDoc): Finding[] => (doc.findings ?? []).filter(f => !f.action_id);

export interface Score {
  items: number;
  unanswered: number;
  passed: number;
  partial: number;
  failed: number;
  na: number;
  /** Items that count: everything answered except not applicable. */
  scored: number;
  earned: number;
  /** null until every item is answered and at least one counts: nothing is scored on a blank or half-answered checklist. */
  percent: number | null;
}

export function scoreInspection(items: readonly { id: string }[], answers: Record<string, AnswerRec> | undefined): Score {
  const s: Score = { items: items.length, unanswered: 0, passed: 0, partial: 0, failed: 0, na: 0, scored: 0, earned: 0, percent: null };
  for (const it of items) {
    const v = answers?.[it.id]?.value;
    if (v === 'pass') s.passed++;
    else if (v === 'partial') s.partial++;
    else if (v === 'fail') s.failed++;
    else if (v === 'na') s.na++;
    else s.unanswered++;
  }
  s.scored = s.passed + s.partial + s.failed;
  s.earned = s.passed * SCORE_WEIGHT.pass + s.partial * SCORE_WEIGHT.partial + s.failed * SCORE_WEIGHT.fail;
  if (s.unanswered === 0 && s.scored > 0) {
    const f = 10 ** SCORE_DECIMALS;
    s.percent = Math.round((s.earned / s.scored) * 100 * f) / f;
  }
  return s;
}

// A quick check whose findings its conductor cannot turn into actions goes to a reviewer instead of being completed.
const needsReviewer = (doc: InspectionDoc, actor: ActorLike) => (doc.findings ?? []).length > 0 && !has(ACTION_RAISERS, actor.role);

// ─── Gates ────────────────────────────────────────────────────────────────

export interface Gate {
  id: GateId;
  label: string;
  ok: boolean;
  reason?: string;
  /** Always false: nobody can pass a gate by writing a justification. */
  overridable: false;
}

function evaluateGate(id: GateId, doc: InspectionDoc, actor?: ActorLike): Gate {
  const base = { id, label: GATES[id], overridable: false as const };
  const items = doc.items ?? [];
  switch (id) {
    case 'template':
      return items.length > 0 ? { ...base, ok: true } : { ...base, ok: false, reason: 'The checklist has no items.' };
    case 'conductor':
      return doc.conductor_id ? { ...base, ok: true } : { ...base, ok: false, reason: 'Nobody is assigned to conduct it.' };
    case 'answered': {
      const n = unansweredItems(doc).length;
      return n === 0 ? { ...base, ok: true } : { ...base, ok: false, reason: `${n} of ${items.length} ${items.length === 1 ? 'item' : 'items'} ${n === 1 ? 'is' : 'are'} not answered.` };
    }
    case 'findings': {
      const n = itemsNeedingFindings(doc).length;
      return n === 0 ? { ...base, ok: true } : { ...base, ok: false, reason: `${n} failed or partial item${n === 1 ? ' has' : 's have'} no finding.` };
    }
    case 'findings_complete': {
      const ids = items.map(i => i.id);
      const n = (doc.findings ?? []).filter(f => findingProblems(f, ids).length > 0).length;
      return n === 0 ? { ...base, ok: true } : { ...base, ok: false, reason: `${n} finding${n === 1 ? ' is' : 's are'} incomplete.` };
    }
    case 'raise_actions': {
      // Only reviewers may raise actions, so a record with findings cannot be finished by anyone else. Without a person to judge, the gate has nothing to say.
      const blocked = !!actor && needsReviewer(doc, actor);
      return blocked ? { ...base, ok: false, reason: 'Its findings need actions, which your role cannot raise: send it to a reviewer.' } : { ...base, ok: true };
    }
    case 'needs_review': {
      if (!actor || needsReviewer(doc, actor)) return { ...base, ok: true };
      return { ...base, ok: false, reason: (doc.findings ?? []).length === 0 ? 'There are no findings to review: complete it.' : 'You can raise its actions yourself: complete it.' };
    }
  }
}

export function gatesFor(step: StepId, doc: InspectionDoc, actor?: ActorLike): Gate[] {
  return (STEP_GATES[step] ?? []).map(id => evaluateGate(id, doc, actor));
}

// ─── What a person can do now ─────────────────────────────────────────────

export interface StepOption {
  id: StepId;
  label: string;
  tone: Tone;
  /** The step can be taken now by this person. */
  enabled: boolean;
  /** Why not, when it cannot be taken. */
  reason?: string;
  needsNote: boolean;
  minNote: number;
  /** An administrator may do it anyway, with a written justification (the segregation rule). */
  needsJustification: boolean;
  gates: Gate[];
}

/** The steps this person's role has at this stage, each marked as available or not, with the reason. */
export function availableSteps(doc: InspectionDoc, actor: ActorLike): StepOption[] {
  const stage = normalizeStage(doc.status);
  if (!stage) return [];
  const kind: Kind = kindOf(doc);
  const out: StepOption[] = [];
  for (const def of Object.values(STEPS)) {
    if (!stepAppliesToKind(def, kind) || !def.from.includes(stage)) continue;
    if (!has(rolesFor(def, kind), actor.role)) continue;
    // One way forward for a quick check's conductor: Complete, or, with findings they cannot raise, Send to a reviewer.
    if (def.id === 'hand_over' && !needsReviewer(doc, actor)) continue;
    if (def.id === 'complete' && needsReviewer(doc, actor)) continue;
    const who = checkActor(def, doc, actor) as { ok: boolean; reason?: string; overridable?: boolean };
    const gates = gatesFor(def.id, doc, actor);
    const failing = gates.find(g => !g.ok);
    let enabled = true;
    let reason: string | undefined;
    let needsJustification = false;
    if (!who.ok) {
      if (who.overridable) needsJustification = true;
      else { enabled = false; reason = who.reason; }
    }
    if (enabled && failing) { enabled = false; reason = failing.reason ?? failing.label; }
    out.push({
      id: def.id, label: def.label, tone: def.tone, enabled, reason,
      needsNote: def.reason, minNote: def.minNote ?? MIN_REASON_CHARS, needsJustification, gates,
    });
  }
  return out;
}

// ─── One step: the decision, and the exact fields it changes ──────────────

export interface LogEntry {
  action: string;
  from: Stage;
  stage: Stage;
  user_id: string;
  user_name: string;
  role: string;
  /** ISO time the step was decided on (the server's own time is in stage_times and last_transition_at). */
  timestamp: string;
  note?: string;
  override?: boolean;
  justification?: string;
  changes?: Record<string, { from: unknown; to: unknown }>;
}

export interface PersonLike { role: string; org_id?: string; status?: string }
/** What the caller knows that the record does not: who the people are (their roles), to check a new conductor. */
export interface Context { people?: Record<string, PersonLike> }
export interface StepFields { conductor_id?: string }

export interface TransitionInput {
  doc: InspectionDoc;
  step: StepId;
  actor: ActorLike;
  now: number;
  note?: string;
  justification?: string;
  fields?: StepFields;
  context?: Context;
}

export type TransitionResult =
  | {
      ok: true;
      from: Stage;
      to: Stage;
      /** Plain field changes (conductor_id, score). */
      patch: Record<string, unknown>;
      /** The signed record this step stamps; the write plan adds server time. */
      record?: { field: RecordName; value: Record<string, unknown> };
      log: LogEntry;
      override: boolean;
      /** The findings that must become actions in this same write (the steps with createsActions). */
      actions: Finding[];
    }
  | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const iso = (ms: number) => new Date(ms).toISOString();

export function prepareTransition(input: TransitionInput): TransitionResult {
  const { doc, step, actor, now } = input;
  const def = STEPS[step];
  if (!def) return fail(`Unknown step "${step}".`);
  if (!doc.number) return fail(LEGACY_MESSAGE);

  const from = normalizeStage(doc.status);
  if (!from) return fail(`This record has an unrecognised status ("${doc.status}") and cannot be progressed.`);
  const kind = kindOf(doc);
  if (!stepAppliesToKind(def, kind)) return fail(`"${def.label}" does not apply to ${article(KIND_LABEL[kind])} ${KIND_LABEL[kind].toLowerCase()}.`);
  if (!def.from.includes(from)) return fail(`"${def.label}" is not available while it is ${STAGE_LABEL[from].toLowerCase()}.`);

  const note = String(input.note ?? '').trim();
  const justification = String(input.justification ?? '').trim();

  const who = checkActor(def, doc, actor, justification) as { ok: boolean; override?: boolean; reason?: string };
  if (!who.ok) return fail(who.reason as string);

  for (const g of gatesFor(step, doc, actor)) if (!g.ok) return fail(g.reason ?? g.label);

  const minNote = def.minNote ?? MIN_REASON_CHARS;
  if (def.reason && note.length < minNote) return fail(`A written note is required (at least ${minNote} characters).`);
  if (note.length > MAX.note) return fail(`The note is too long (at most ${MAX.note} characters).`);

  const f = input.fields ?? {};
  const to = targetStage(def, from);
  const patch: Record<string, unknown> = {};
  let changes: LogEntry['changes'];
  let record: { field: RecordName; value: Record<string, unknown> } | undefined;
  let actions: Finding[] = [];

  if (step === 'reassign') {
    const next = String(f.conductor_id ?? '').trim();
    if (!next) return fail('Choose the new conductor.');
    if (next.length > MAX.id) return fail('The conductor is not valid.');
    if (next === doc.conductor_id) return fail('That person is already the conductor.');
    const people = input.context?.people;
    if (people) {
      const p = people[next];
      if (!p) return fail('That person is not in this organisation.');
      if (p.status && p.status !== 'active') return fail('That person is not active.');
      if (!has(CONDUCTORS[kind], p.role)) return fail(`That person's role cannot conduct ${article(KIND_LABEL[kind])} ${KIND_LABEL[kind].toLowerCase()}.`);
    }
    patch.conductor_id = next;
    changes = { conductor_id: { from: doc.conductor_id ?? '', to: next } };
  } else if (def.record) {
    if (def.writes.includes('score')) patch.score = { ...scoreInspection(doc.items ?? [], doc.answers) };
    if (def.createsActions) actions = findingsNeedingActions(doc);
    record = { field: def.record, value: { by: actor.id, ...(note ? { note } : {}) } };
  }

  const override = !!who.override;
  const log: LogEntry = {
    action: step, from, stage: to,
    user_id: actor.id, user_name: actor.name || actor.id, role: actor.role, timestamp: iso(now),
    ...(note ? { note } : {}),
    ...(override ? { override: true, justification } : {}),
    ...(changes ? { changes } : {}),
  };
  return { ok: true, from, to, patch, ...(record ? { record } : {}), log, override, actions };
}

// ─── A new record ─────────────────────────────────────────────────────────

export type ValidatedNew = { ok: true; value: Record<string, unknown> } | { ok: false; problems: string[] };

export const canCreate = (kind: Kind, actor: ActorLike): boolean => has(CONDUCTORS[kind], actor.role);

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Characters that would break a dotted field path (answers.<id>) or a document path. */
const BAD_ID = /[./\[\]~*`]/;

/**
 * Keeps only the fields a person chooses and checks them. `stage` is the stage it will be created in. The same limits
 * will be in the database rules.
 */
export function validateNewInspection(raw: Record<string, any>, stage: Stage, actor: ActorLike, context?: Context): ValidatedNew {
  const problems: string[] = [];
  const value: Record<string, unknown> = {};
  for (const k of CONTENT_KEYS) if (raw[k] !== undefined && raw[k] !== null) value[k] = raw[k];

  const kind = str(value.kind);
  const kindOk = (KINDS as readonly string[]).includes(kind);
  if (!kindOk) problems.push('Choose what kind of record this is.');
  else {
    const label = KIND_LABEL[kind as Kind].toLowerCase();
    if (!canCreate(kind as Kind, actor)) problems.push(`Your role (${actor.role || 'unknown'}) cannot create ${article(label)} ${label}.`);
    if (!(CREATE_STAGES[kind as Kind] as readonly string[]).includes(stage)) problems.push(`${articleCap(label)} ${label} cannot be created as ${stage.replace('_', ' ')}.`);
  }
  value.kind = kind;

  const title = str(value.title);
  if (!title) problems.push('Give it a title.');
  else if (title.length > MAX.title) problems.push(`The title is too long (at most ${MAX.title} characters).`);
  value.title = title;

  const project = str(value.project_id);
  if (!project) problems.push('A project must be selected.');
  else if (project.length > MAX.id) problems.push('The project is not valid.');
  value.project_id = project;

  if (value.scope !== undefined) {
    if (typeof value.scope !== 'string' || value.scope.length > MAX.text) problems.push(`The scope is too long (at most ${MAX.text} characters).`);
    else value.scope = value.scope.trim();
  }
  if (value.location !== undefined) {
    const loc = value.location;
    if (!isObj(loc) || typeof loc.text !== 'string' || loc.text.length > MAX.title) problems.push('The location is not valid.');
    else value.location = { text: loc.text.trim() };
  }
  if (value.template !== undefined) {
    const t: any = value.template;
    const okVersion = t?.version === undefined || (Number.isInteger(t.version) && t.version >= 1);
    if (!isObj(t) || !str(t.id) || str(t.id).length > MAX.id || typeof t.title !== 'string' || t.title.length > MAX.title || !okVersion) problems.push('The template is not valid.');
    else value.template = { id: str(t.id), title: t.title.trim(), ...(t.version !== undefined ? { version: t.version } : {}) };
  }

  const items = value.items;
  if (!Array.isArray(items) || items.length < 1) problems.push('The checklist needs at least one item.');
  else if (items.length > MAX.items) problems.push(`Too many checklist items (at most ${MAX.items}).`);
  else {
    const seen = new Set<string>();
    const clean: TemplateItem[] = [];
    items.forEach((it: any, i: number) => {
      const id = str(it?.id);
      const text = str(it?.text);
      if (!id || id.length > MAX.id || BAD_ID.test(id)) problems.push(`Item ${i + 1} has no valid id.`);
      else if (seen.has(id)) problems.push(`Two items share the id "${id}".`);
      else seen.add(id);
      if (!text) problems.push(`Item ${i + 1} has no text.`);
      else if (text.length > MAX.text) problems.push(`Item ${i + 1} is too long (at most ${MAX.text} characters).`);
      const one: TemplateItem = { id, text };
      for (const k of ['section', 'ref'] as const) {
        if (it?.[k] === undefined) continue;
        if (typeof it[k] !== 'string' || it[k].length > MAX.title) problems.push(`Item ${i + 1}: "${k}" is not valid.`);
        else if (it[k].trim()) one[k] = it[k].trim();
      }
      clean.push(one);
    });
    value.items = clean;
  }

  if (value.due_date !== undefined && !isIsoDate(value.due_date)) problems.push('The due date must be a real date.');
  else if (kindOk && kind !== 'quick' && value.due_date === undefined) problems.push('Choose the day it is due.');

  const conductor = str(value.conductor_id);
  if (kindOk && kind === 'quick') {
    if (conductor && conductor !== actor.id) problems.push('A quick check is conducted by whoever makes it.');
  } else if (stage === 'scheduled') {
    if (!conductor) problems.push('Choose who will conduct it.');
    else if (conductor.length > MAX.id) problems.push('The conductor is not valid.');
    else if (context?.people) {
      const p = context.people[conductor];
      if (!p) problems.push('The conductor is not in this organisation.');
      else if (p.status && p.status !== 'active') problems.push('The conductor is not active.');
      else if (kindOk && !has(CONDUCTORS[kind as Kind], p.role)) problems.push(`The conductor's role cannot conduct ${article(KIND_LABEL[kind as Kind])} ${KIND_LABEL[kind as Kind].toLowerCase()}.`);
    }
  } else if (stage === 'in_progress') {
    if (conductor && conductor !== actor.id) problems.push('Whoever starts it now must be its conductor.');
  }
  if (conductor) value.conductor_id = conductor;
  else delete value.conductor_id;

  if (problems.length) return { ok: false, problems };
  return { ok: true, value };
}

// ─── Saving answers and findings while in progress ────────────────────────

export interface SaveNext { answers?: Record<string, AnswerRec>; findings?: Finding[] }
export type ValidatedSave =
  | { ok: true; answers?: Record<string, AnswerRec>; findings?: Finding[] }
  | { ok: false; reason: string };

/**
 * The conductor records answers and findings while the record is in progress. A finding that already has an action is
 * locked: change the action, not the finding. Findings may be unfinished here; the gates check them at submission.
 */
export function validateSave(doc: InspectionDoc, actor: ActorLike, next: SaveNext): ValidatedSave {
  if (!doc.number) return fail(LEGACY_MESSAGE);
  const stage = normalizeStage(doc.status);
  if (!stage || !(ANSWERABLE_STAGES as readonly string[]).includes(stage)) return fail('Answers can be saved only while it is in progress.');
  const kind = kindOf(doc);
  if (!has(CONDUCTORS[kind], actor.role) || !doc.conductor_id || actor.id !== doc.conductor_id) return fail('Only the conductor can record answers.');
  if (next.answers === undefined && next.findings === undefined) return fail('There is nothing to save.');

  const ids = new Set((doc.items ?? []).map(i => i.id));
  const out: { ok: true; answers?: Record<string, AnswerRec>; findings?: Finding[] } = { ok: true };

  if (next.answers !== undefined) {
    if (!isObj(next.answers)) return fail('The answers are not valid.');
    const answers: Record<string, AnswerRec> = {};
    for (const [id, a] of Object.entries(next.answers)) {
      if (!ids.has(id)) return fail('An answer refers to an item that is not in this checklist.');
      if (!isObj(a) || Object.keys(a).some(k => k !== 'value' && k !== 'note')) return fail('An answer is not valid.');
      if (!(ANSWERS as readonly string[]).includes(String(a.value))) return fail('An answer must be pass, fail, partial or not applicable.');
      if (a.note !== undefined && (typeof a.note !== 'string' || a.note.length > MAX.note)) return fail(`A note on an answer is too long (at most ${MAX.note} characters).`);
      answers[id] = { value: a.value, ...(a.note ? { note: a.note.trim() } : {}) };
    }
    out.answers = answers;
  }

  if (next.findings !== undefined) {
    if (!Array.isArray(next.findings) || next.findings.length > MAX.findings) return fail(`The findings are not valid (at most ${MAX.findings}).`);
    const before = new Map((doc.findings ?? []).map(f => [f.id, f]));
    const seen = new Set<string>();
    const findings: Finding[] = [];
    for (const f of next.findings) {
      if (!isObj(f)) return fail('A finding is not valid.');
      const id = str(f.id);
      if (!id || id.length > MAX.id) return fail('A finding has no valid id.');
      if (seen.has(id)) return fail('Two findings share an id.');
      seen.add(id);
      if (f.item_id !== undefined && (typeof f.item_id !== 'string' || !ids.has(f.item_id))) return fail('A finding refers to an item that is not in this checklist.');
      for (const [k, max] of [['description', MAX.text], ['risk', 20], ['owner_id', MAX.id], ['due_date', 10]] as const) {
        if (f[k] !== undefined && (typeof f[k] !== 'string' || f[k].length > max)) return fail(`A finding's ${k.replace(/_/g, ' ')} is not valid.`);
      }
      const ev = f.evidence ?? [];
      if (!Array.isArray(ev) || ev.length > MAX.evidence) return fail(`A finding has too many pieces of evidence (at most ${MAX.evidence}).`);
      const evidence: EvidenceRef[] = [];
      for (const e of ev) {
        if (!isObj(e) || typeof e.url !== 'string' || !e.url.startsWith('https://') || e.url.length > MAX.url) return fail('Evidence must be an https link.');
        if (e.name !== undefined && (typeof e.name !== 'string' || e.name.length > MAX.title)) return fail('An evidence name is too long.');
        evidence.push({ url: e.url, ...(e.name ? { name: e.name } : {}) });
      }
      const old = before.get(id);
      const hasLink = f.action_id !== undefined || f.action_ref !== undefined;
      const one: Finding = {
        id, ...(f.item_id !== undefined ? { item_id: f.item_id } : {}),
        description: String(f.description ?? ''), risk: String(f.risk ?? ''), owner_id: String(f.owner_id ?? ''), due_date: String(f.due_date ?? ''),
        ...(evidence.length ? { evidence } : {}),
        ...(old?.action_id ? { action_id: old.action_id } : {}), ...(old?.action_ref ? { action_ref: old.action_ref } : {}),
      };
      if (hasLink && (f.action_id !== old?.action_id || f.action_ref !== old?.action_ref)) return fail('The link between a finding and its action cannot be set here.');
      if (old?.action_id && JSON.stringify({ ...one }) !== JSON.stringify({ ...normalizeFinding(old) })) return fail('A finding that already has an action cannot be changed here: change the action.');
      findings.push(one);
    }
    for (const old of before.values()) if (old.action_id && !seen.has(old.id)) return fail('A finding that already has an action cannot be removed: change the action.');
    out.findings = findings;
  }
  return out;
}

/** A stored finding as validateSave writes it (key order and defaults), to compare a locked finding with what came back. */
function normalizeFinding(f: Finding): Finding {
  return {
    id: f.id, ...(f.item_id !== undefined ? { item_id: f.item_id } : {}),
    description: String(f.description ?? ''), risk: String(f.risk ?? ''), owner_id: String(f.owner_id ?? ''), due_date: String(f.due_date ?? ''),
    ...(f.evidence && f.evidence.length ? { evidence: f.evidence.map(e => ({ url: e.url, ...(e.name ? { name: e.name } : {}) })) } : {}),
    ...(f.action_id ? { action_id: f.action_id } : {}), ...(f.action_ref ? { action_ref: f.action_ref } : {}),
  };
}
