// What the inspections screens show and send, as plain functions: which records to list for a tab and filters, in what order,
// the counts in the summary, how a score reads, and the content the create form sends. No React, so it is tested directly.

import { MIN_JUSTIFICATION_CHARS, ORG_WIDE } from '../shared/roles';
import { CONDUCTORS, FINDING_ANSWERS, KINDS, MAX, STAFF, kindOf, type AnswerValue, type Kind } from './model';
import type { Draft, SaveState } from './autosave';
import { availableSteps, isOverdue, normalizeStage, type ActorLike, type Finding, type InspectionDoc, type Score, type StepOption, type TemplateItem } from './engine';

export type Tab = 'me' | 'todo' | 'review' | 'done' | 'all';
export const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'me', label: 'Awaiting me' }, { id: 'todo', label: 'To do' }, { id: 'review', label: 'To review' }, { id: 'done', label: 'Done' }, { id: 'all', label: 'All' },
];
export interface Filters { tab: Tab; kind: Kind | 'all'; project: string; q: string; overdueOnly: boolean }
export const NO_FILTERS: Filters = { tab: 'me', kind: 'all', project: 'all', q: '', overdueOnly: false };

const stageOf = (r: InspectionDoc) => normalizeStage(r.status);

/** Waiting for this person: their own to-do record, or a submitted record they may close or send back. */
export function awaitingMe(r: InspectionDoc, actor: ActorLike | null): boolean {
  if (!actor) return false;
  const stage = stageOf(r);
  if (stage === 'scheduled' || stage === 'in_progress') return r.conductor_id === actor.id;
  if (stage === 'submitted') return availableSteps(r, actor).some(s => (s.id === 'close' || s.id === 'review_close' || s.id === 'send_back') && s.enabled);
  return false;
}

export function inTab(r: InspectionDoc, tab: Tab, actor: ActorLike | null): boolean {
  const stage = stageOf(r);
  switch (tab) {
    case 'me': return awaitingMe(r, actor);
    case 'todo': return stage === 'scheduled' || stage === 'in_progress';
    case 'review': return stage === 'submitted';
    case 'done': return stage === 'closed' || stage === 'cancelled';
    default: return true;
  }
}

export type NameOf = (id: string | undefined) => string;

/** Number, title, place, scope, conductor name and the old audit number all answer a search. */
export function matchesText(r: InspectionDoc, q: string, nameOf: NameOf): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  const hay = [r.number, r.title, r.location?.text, r.scope, nameOf(r.conductor_id), r.legacy_number]
    .filter(Boolean).join(' ').toLowerCase();
  return needle.split(/\s+/).every(w => hay.includes(w));
}

export function filterRecords(list: InspectionDoc[], f: Filters, actor: ActorLike | null, today: string, nameOf: NameOf): InspectionDoc[] {
  return (list ?? []).filter(r =>
    inTab(r, f.tab, actor)
    && (f.kind === 'all' || kindOf(r) === f.kind)
    && (f.project === 'all' || r.project_id === f.project)
    && (!f.overdueOnly || isOverdue(r, today))
    && matchesText(r, f.q, nameOf));
}

/** Overdue first, then the rest of the to-do by due date, then waiting for review, then finished (newest number first). */
export function sortRecords(list: InspectionDoc[], today: string): InspectionDoc[] {
  const rank = (r: InspectionDoc): number => {
    const s = stageOf(r);
    if (s === 'scheduled' || s === 'in_progress') return isOverdue(r, today) ? 0 : 1;
    return s === 'submitted' ? 2 : 3;
  };
  const due = (r: InspectionDoc) => (typeof r.due_date === 'string' && r.due_date ? r.due_date : '9999-99-99');
  return [...(list ?? [])].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra <= 1) return due(a).localeCompare(due(b)) || String(a.number).localeCompare(String(b.number));
    return String(b.number).localeCompare(String(a.number));
  });
}

export interface Summary { todo: number; overdue: number; review: number; me: number; done: number }
export function summarize(list: InspectionDoc[], actor: ActorLike | null, today: string): Summary {
  const s: Summary = { todo: 0, overdue: 0, review: 0, me: 0, done: 0 };
  for (const r of list ?? []) {
    const stage = stageOf(r);
    if (stage === 'scheduled' || stage === 'in_progress') { s.todo++; if (isOverdue(r, today)) s.overdue++; }
    else if (stage === 'submitted') s.review++;
    else if (stage === 'closed' || stage === 'cancelled') s.done++;
    if (awaitingMe(r, actor)) s.me++;
  }
  return s;
}

/** The score as a plain figure, or that there is none. No pass or fail wording: a percentage is not a verdict. */
export function scoreText(r: InspectionDoc): string {
  const stage = stageOf(r);
  if (stage !== 'submitted' && stage !== 'closed') return '';
  const p = (r.score as unknown as Score | undefined)?.percent;
  return typeof p === 'number' ? `${p}%` : 'Not scored';
}

// ─── the create form ──────────────────────────────────────────────────────

export interface UserLite { id: string; name?: string; email?: string; org_id?: string; role?: string; status?: string; project_ids?: string[] }
export interface TemplateLite {
  id: string;
  title?: Record<string, string> | string;
  items?: Array<{ id: unknown; text?: Record<string, string> | string; category?: unknown }>;
}
export interface CreateForm { kind: Kind; title: string; projectId: string; templateId: string; dueDate: string; conductorId: string; location: string; scope: string }

/** A text that may be stored per language: the reader's language, then English, then anything. */
export function textOf(t: unknown, lang: string): string {
  if (typeof t === 'string') return t.trim();
  if (t && typeof t === 'object') {
    const o = t as Record<string, unknown>;
    const v = o[lang] ?? o.en ?? Object.values(o).find(x => typeof x === 'string' && x.trim());
    return typeof v === 'string' ? v.trim() : '';
  }
  return '';
}
/** Ids that would break a dotted path (answers.<id>) are cleaned, as the database requires. */
export const safeItemId = (v: unknown): string => String(v ?? '').trim().replace(/[./\[\]~*`]/g, '_');

/** The checklist as the record keeps it: a COPY of the template's items, so a later change to the template never changes a record. */
export function itemsFromTemplate(tpl: TemplateLite | undefined, lang: string): TemplateItem[] {
  const out: TemplateItem[] = [];
  const seen = new Set<string>();
  for (const it of tpl?.items ?? []) {
    const id = safeItemId(it.id);
    const text = textOf(it.text, lang);
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    const section = typeof it.category === 'string' ? it.category.trim() : '';
    out.push({ id, text, ...(section ? { section } : {}) });
  }
  return out;
}

/** What the form sends to the service. Empty optional fields are left out; the engine validates the rest. */
export function buildCreateContent(f: CreateForm, tpl: TemplateLite | undefined, lang: string): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: f.kind, title: f.title.trim(), project_id: f.projectId, items: itemsFromTemplate(tpl, lang) };
  if (tpl) out.template = { id: tpl.id, title: textOf(tpl.title, lang) || tpl.id };
  if (f.kind !== 'quick') {
    if (f.dueDate) out.due_date = f.dueDate;
    if (f.conductorId) out.conductor_id = f.conductorId;
  }
  if (f.location.trim()) out.location = { text: f.location.trim() };
  if (f.scope.trim()) out.scope = f.scope.trim();
  return out;
}

/** The people who may conduct this kind in this project: active, of a role that can, and on the project (or org-wide). */
export function conductorChoices(kind: Kind, users: UserLite[], projectId: string): UserLite[] {
  return (users ?? []).filter(u =>
    (!u.status || u.status === 'active')
    && (CONDUCTORS[kind] as readonly string[]).includes(u.role ?? '')
    && ((ORG_WIDE as readonly string[]).includes(u.role ?? '') || !projectId || (u.project_ids ?? []).includes(projectId)));
}

/** The kinds this person may create (none for a viewer). */
export const creatableKinds = (actor: ActorLike | null, can: (k: Kind, a: ActorLike) => boolean): Kind[] => (actor ? KINDS.filter(k => can(k, actor)) : []);

// ─── a step that needs a form ─────────────────────────────────────────────

export const stepNeedsForm = (o: StepOption): boolean => o.needsNote || o.needsJustification || o.id === 'reassign';

/** What is missing from a step's form, in words; '' when it can be sent. The engine checks again before anything is written. */
export function stepProblem(o: StepOption, note: string, justification: string, conductor: string): string {
  if (o.needsNote && note.trim().length < o.minNote) return `Write a note of at least ${o.minNote} characters.`;
  if (o.needsJustification && justification.trim().length < MIN_JUSTIFICATION_CHARS) return `Write a justification of at least ${MIN_JUSTIFICATION_CHARS} characters. It is kept in the history and flagged.`;
  if (o.id === 'reassign' && !conductor) return 'Choose the new conductor.';
  return '';
}

// ─── conducting a record ──────────────────────────────────────────────────

export const blankFinding = (id: string, itemId?: string): Finding => ({ id, ...(itemId ? { item_id: itemId } : {}), description: '', risk: '', owner_id: '', due_date: '' });
const untouched = (f: Finding) => !f.action_id && !f.description && !f.risk && !f.owner_id && !f.due_date && !f.evidence?.length;
/** A finding nobody wrote anything in goes when its item no longer needs one. */
const tidy = (list: Finding[], itemId: string) => list.filter(f => f.item_id !== itemId || !untouched(f));

/** Fail and Partial open a finding. Choosing the same answer again changes nothing (a double tap must not erase it). */
export function setAnswer(d: Draft, itemId: string, value: AnswerValue, newId: () => string): Draft {
  if (d.answers[itemId]?.value === value) return d;
  const answers = { ...d.answers, [itemId]: { ...d.answers[itemId], value } };
  if (!FINDING_ANSWERS.includes(value)) return { answers, findings: tidy(d.findings, itemId) };
  const has = d.findings.some(f => f.item_id === itemId) || d.findings.length >= MAX.findings;
  return { answers, findings: has ? d.findings : [...d.findings, blankFinding(newId(), itemId)] };
}
export function clearAnswer(d: Draft, itemId: string): Draft {
  const answers = { ...d.answers };
  delete answers[itemId];
  return { answers, findings: tidy(d.findings, itemId) };
}
export function setNote(d: Draft, itemId: string, note: string): Draft {
  const a = d.answers[itemId];
  return a ? { ...d, answers: { ...d.answers, [itemId]: { value: a.value, ...(note ? { note } : {}) } } } : d;
}
export const addFinding = (d: Draft, id: string, itemId?: string): Draft => (d.findings.length >= MAX.findings ? d : { ...d, findings: [...d.findings, blankFinding(id, itemId)] });
/** A finding that already has an action is locked: the action is changed instead. */
export const editFinding = (d: Draft, id: string, change: Partial<Finding>): Draft => ({ ...d, findings: d.findings.map(f => (f.id === id && !f.action_id ? { ...f, ...change } : f)) });
export const removeFinding = (d: Draft, id: string): Draft => ({ ...d, findings: d.findings.filter(f => f.id !== id || !!f.action_id) });
const evidenceOf = (d: Draft, id: string) => d.findings.find(f => f.id === id)?.evidence ?? [];
export const addEvidence = (d: Draft, id: string, url: string, name: string): Draft => editFinding(d, id, { evidence: [...evidenceOf(d, id), { url, name }] });
export const removeEvidence = (d: Draft, id: string, url: string): Draft => editFinding(d, id, { evidence: evidenceOf(d, id).filter(e => e.url !== url) });

/** Who can be made responsible: active staff who can see the project. */
export const ownerChoices = (users: UserLite[], projectId: string): UserLite[] => (users ?? []).filter(u =>
  (!u.status || u.status === 'active') && (STAFF as readonly string[]).includes(u.role ?? '')
  && ((ORG_WIDE as readonly string[]).includes(u.role ?? '') || !projectId || (u.project_ids ?? []).includes(projectId)));

/** The line that says where the answers are. `durable`: this device keeps unsent writes through a reload. */
export function saveText(state: SaveState, problem: string, durable: boolean, online: boolean): string {
  const line = state === 'failed' ? `Not saved: ${problem}`
    : state === 'typing' ? 'Saving…'
    : state === 'sending' ? (durable ? 'Saved on this device, not on the server yet.' : 'Not saved yet. Keep this screen open.')
    : state === 'saved' ? 'Saved.' : '';
  if (online) return line;
  const off = durable ? 'You are offline. Answers are kept on this device and sent later.' : 'You are offline and this device cannot keep answers. Keep this screen open.';
  return state === 'failed' ? `${off} ${line}` : off;
}

// ─── old and numbered records ─────────────────────────────────────────────

/** A record made before the numbered system: it has no number, so the database keeps it read-only. */
export const isLegacyRecord = (r: { number?: unknown }): boolean => !r.number;

/**
 * Splits the collection into the records of the numbered system and the old ones nobody has upgraded yet. An old record
 * that the upgrade has copied (a numbered record names it in legacy_id) is left out: it would show twice.
 */
export function splitRecords(list: InspectionDoc[]): { records: InspectionDoc[]; legacy: InspectionDoc[]; upgradedLegacy: number } {
  const copied = new Set((list ?? []).filter(r => !!r.number && !!r.legacy_id).map(r => r.legacy_id as string));
  const records: InspectionDoc[] = [];
  const legacy: InspectionDoc[] = [];
  let upgradedLegacy = 0;
  for (const r of list ?? []) {
    if (!isLegacyRecord(r)) records.push(r);
    else if (r.id && copied.has(r.id)) upgradedLegacy++;
    else legacy.push(r);
  }
  return { records, legacy, upgradedLegacy };
}
