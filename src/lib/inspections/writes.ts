// Turns decisions into the exact documents and field updates to write. Pure: no Firebase. Server time is a sentinel
// which the service layer swaps for Firestore's serverTimestamp (and the rules simulator swaps for a simulated clock),
// so what is tested is what is written.

import { buildNewAction } from '../actions/writes';
import { validateNewAction } from '../actions/engine';
import { diffSection, same, SERVER_TIME } from '../shared/writes';
import {
  ACTION_KIND, ACTION_PRIORITY, ACTION_SOURCE, ACTION_TITLE_MAX, CONTENT_KEYS, KIND_LABEL, counterDocId, formatNumber, kindOf,
  type Kind, type Risk, type Stage,
} from './model';
import type { ActorLike, Finding, InspectionDoc, LogEntry, TransitionResult, ValidatedSave } from './engine';

const iso = (ms: number) => new Date(ms).toISOString();

// ─── A new record ─────────────────────────────────────────────────────────

export interface NewInspectionArgs {
  orgId: string;
  actor: ActorLike;
  /** Already cleaned by validateNewInspection. */
  content: Record<string, unknown>;
  /** Planned for a day, or started at once. */
  status: Extract<Stage, 'scheduled' | 'in_progress'>;
  year: number;
  /** The next number of the counter of this kind. */
  n: number;
  now: number;
}

/** The new record, and the counter document that must be written with it. */
export function buildNewInspection(a: NewInspectionArgs): {
  inspection: Record<string, unknown>;
  counter: { docId: string; org_id: string; year: number; value: number };
} {
  const kind = a.content.kind as Kind;
  const entry: LogEntry = {
    action: 'create', from: a.status, stage: a.status,
    user_id: a.actor.id, user_name: a.actor.name || a.actor.id, role: a.actor.role, timestamp: iso(a.now),
  };
  const content: Record<string, unknown> = {};
  for (const k of CONTENT_KEYS) if (a.content[k] !== undefined) content[k] = a.content[k];
  const chosen = typeof content.conductor_id === 'string' ? content.conductor_id : '';
  const inspection: Record<string, unknown> = {
    ...content,
    // a quick check, or a record started at once, is conducted by whoever makes it
    conductor_id: kind === 'quick' ? a.actor.id : chosen || a.actor.id,
    org_id: a.orgId,
    creator_id: a.actor.id,
    status: a.status,
    number: formatNumber(kind, a.year, a.n),
    inspection_year: a.year,
    answers: {},
    findings: [],
    history: [entry],
    stage_times: { [a.status]: SERVER_TIME },
    last_transition_at: SERVER_TIME,
    created_at: SERVER_TIME,
    updated_at: SERVER_TIME,
  };
  return { inspection, counter: { docId: counterDocId(kind, a.orgId, a.year), org_id: a.orgId, year: a.year, value: a.n } };
}

// ─── One step ─────────────────────────────────────────────────────────────

/** The links a submission writes into the findings: which action each finding became. */
export type FindingLinks = Record<string, { action_id: string; action_ref: string }>;

/** The dotted-path update for one step: status, the appended history entry, server times, and the step's own fields. */
export function planTransitionWrite(
  doc: InspectionDoc,
  r: Extract<TransitionResult, { ok: true }>,
  links?: FindingLinks,
): { update: Record<string, unknown> } {
  const update: Record<string, unknown> = {
    history: [...(doc.history ?? []), r.log],
    last_transition_at: SERVER_TIME,
    updated_at: SERVER_TIME,
    ...r.patch,
  };
  if (r.to !== r.from) {
    update.status = r.to;
    update[`stage_times.${r.to}`] = SERVER_TIME;
  }
  if (r.record) update[r.record.field] = { ...r.record.value, at: SERVER_TIME };
  if (links && Object.keys(links).length > 0) {
    update.findings = (doc.findings ?? []).map(f => (links[f.id] ? { ...f, ...links[f.id] } : f));
  }
  return { update };
}

// ─── Saving answers and findings ──────────────────────────────────────────

/**
 * What saving changes, field by field: one dotted path per answer, so two devices recording different answers cannot
 * overwrite each other; the findings as a whole list. Nothing changed means nothing to write.
 */
export function planSaveWrite(doc: InspectionDoc, v: Extract<ValidatedSave, { ok: true }>): { changed: boolean; update: Record<string, unknown> } {
  const update: Record<string, unknown> = {};
  if (v.answers) Object.assign(update, diffSection('answers', doc.answers ?? {}, v.answers));
  if (v.findings && !same(v.findings, doc.findings ?? [])) update.findings = v.findings;
  if (Object.keys(update).length === 0) return { changed: false, update };
  update.updated_at = SERVER_TIME;
  return { changed: true, update };
}

// ─── Findings become actions ──────────────────────────────────────────────

export interface FindingActionArgs {
  /** The record as just read from the server (it carries id, org_id, project_id, number and the checklist). */
  doc: InspectionDoc;
  actor: ActorLike;
  /** The findings that have no action yet (TransitionResult.actions). */
  findings: Finding[];
  /** The year of the actions counter. */
  year: number;
  /** The next number of the ACTIONS counter: the value read from it, plus one. */
  startN: number;
  /** One new action document id per finding, in order. */
  ids: string[];
  now: number;
}

export type FindingActionPlan =
  | {
      ok: true;
      actions: Array<{ id: string; action: Record<string, unknown> }>;
      links: FindingLinks;
      /** The value to write back to the actions counter, or null when no action is made. */
      counterValue: number | null;
    }
  | { ok: false; reason: string };

const firstLine = (s: string) => String(s ?? '').split('\n')[0].trim();
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

export function planFindingActions(a: FindingActionArgs): FindingActionPlan {
  const { doc, findings } = a;
  if (findings.length === 0) return { ok: true, actions: [], links: {}, counterValue: null };
  if (!doc.id || !doc.org_id || !doc.project_id || !doc.number) return { ok: false, reason: 'The record is missing its id, organisation, project or number, so its findings cannot become actions.' };
  if (a.ids.length !== findings.length) return { ok: false, reason: 'There must be one action id for each finding.' };

  const kind = kindOf(doc);
  const actions: Array<{ id: string; action: Record<string, unknown> }> = [];
  const links: FindingLinks = {};
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i];
    const priority = ACTION_PRIORITY[f.risk as Risk];
    if (!priority) return { ok: false, reason: `Finding ${i + 1} has no valid risk.` };
    const item = (doc.items ?? []).find(it => it.id === f.item_id);
    const description = [
      item ? `Checklist item: ${item.text}` : '',
      `Finding: ${String(f.description ?? '').trim()}`,
      `Raised from ${KIND_LABEL[kind].toLowerCase()} ${doc.number}${doc.title ? ` (${doc.title})` : ''}.`,
    ].filter(Boolean).join('\n');
    const v = validateNewAction({
      project_id: doc.project_id,
      title: clip(`${doc.number}: ${firstLine(f.description)}`, ACTION_TITLE_MAX),
      description: clip(description, 4000),
      kind: ACTION_KIND,
      priority,
      owner_id: f.owner_id,
      due_date: f.due_date,
      source: { type: ACTION_SOURCE[kind], id: doc.id, ref: doc.number, item: f.id },
    });
    if (v.ok === false) return { ok: false, reason: `Finding ${i + 1} cannot become an action: ${v.problems.join(' ')}` };
    const built = buildNewAction({ orgId: doc.org_id, actor: a.actor, input: v.value, year: a.year, n: a.startN + i, now: a.now });
    actions.push({ id: a.ids[i], action: built.action });
    links[f.id] = { action_id: a.ids[i], action_ref: String(built.action.number) };
  }
  return { ok: true, actions, links, counterValue: a.startN + findings.length - 1 };
}
