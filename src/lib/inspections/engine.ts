// The pure logic of inspections, audits and quick checks: who may do a step, what must be true before it, what a
// score is, whether a finding is complete, whether something is overdue. No Firebase, no React and no clock:
// everything a test or a screen needs is passed in. The table it follows is model.ts.

import {
  ANSWERS, FINDING_ANSWERS, MAX, MIN_FINDING_CHARS, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, RISKS,
  SCORE_DECIMALS, SCORE_WEIGHT, STAGES, STEPS, STEP_GATES, TO_DO_STAGES, GATES, kindOf, rolesFor, stepAppliesToKind,
  type GateId, type Kind, type Stage, type StepDef, type StepId, type Tone,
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
  created_by?: string;
  /** The checklist as it was when the inspection was made (a copy: later edits of the template never change it). */
  items?: TemplateItem[];
  answers?: Record<string, AnswerRec>;
  findings?: Finding[];
  /** YYYY-MM-DD: the day it is due. */
  due_date?: string;
  submission?: { by: string; at?: unknown };
  closure?: { by: string; at?: unknown; note?: string };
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

// ─── Gates ────────────────────────────────────────────────────────────────

export interface Gate {
  id: GateId;
  label: string;
  ok: boolean;
  reason?: string;
  /** Always false: nobody can pass a gate by writing a justification. */
  overridable: false;
}

function evaluateGate(id: GateId, doc: InspectionDoc): Gate {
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
  }
}

export function gatesFor(step: StepId, doc: InspectionDoc): Gate[] {
  return (STEP_GATES[step] ?? []).map(id => evaluateGate(id, doc));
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
    const who = checkActor(def, doc, actor) as { ok: boolean; reason?: string; overridable?: boolean };
    const gates = gatesFor(def.id, doc);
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
