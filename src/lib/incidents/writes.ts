// Turns engine decisions into the exact documents / field updates to write. Pure: no Firebase. Server time is a
// sentinel which the service layer swaps for Firestore's serverTimestamp (and the rules simulator swaps for a
// simulated clock), so what is tested is what is written.

import { formatNumber } from '../shared/counters';
import { SERVER_TIME } from '../shared/writes';
import { CONTENT_KEYS, type Stage } from './model';
import type { ActorLike, IncidentDoc, LogEntry, TransitionResult } from './engine';

const iso = (ms: number) => new Date(ms).toISOString();

export interface NewReportArgs {
  orgId: string;
  actor: ActorLike;
  /** Already cleaned by validateNewReport. */
  content: Record<string, unknown>;
  /** A report starts as a draft, or submitted at once (what the reporting form does). */
  status: Extract<Stage, 'draft' | 'submitted'>;
  year: number;
  n: number;
  now: number;
}

/** The new report document and the counter document that must be written with it. */
export function buildNewReport(a: NewReportArgs): { report: Record<string, unknown>; counter: { org_id: string; year: number; value: number } } {
  const entry: LogEntry = {
    action: 'create', from: a.status, stage: a.status,
    user_id: a.actor.id, user_name: a.actor.name || a.actor.id, role: a.actor.role, timestamp: iso(a.now),
  };
  const content: Record<string, unknown> = {};
  for (const k of CONTENT_KEYS) if (a.content[k] !== undefined) content[k] = a.content[k];
  const report: Record<string, unknown> = {
    ...content,
    reported_at: typeof content.reported_at === 'string' ? content.reported_at : iso(a.now),
    org_id: a.orgId,
    creator_id: a.actor.id,
    reporter_id: a.actor.id,
    status: a.status,
    number: formatNumber('inc', a.year, a.n),
    report_year: a.year,
    capa: [],
    acknowledgements: [],
    history: [entry],
    stage_times: { [a.status]: SERVER_TIME },
    last_transition_at: SERVER_TIME,
    updated_at: SERVER_TIME,
  };
  return { report, counter: { org_id: a.orgId, year: a.year, value: a.n } };
}

/** The dotted-path update for one step: status, the appended history entry, server times, and the step's own fields. */
export function planTransitionWrite(doc: IncidentDoc, r: Extract<TransitionResult, { ok: true }>): { update: Record<string, unknown> } {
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
  return { update };
}
