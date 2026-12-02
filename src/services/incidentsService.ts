// Firestore side of the incident system (the `reports` collection). All the decisions (who may do what, what is
// valid) live in src/lib/incidents; this file only reads and writes.
//
// Rules of the road (the same as the permit and action services):
//  * Every step re-reads the report FROM THE SERVER first, so a stale screen can never act on an old copy.
//  * Creating a report is ONE transaction: the yearly counter is read and bumped, and the report is written with it,
//    so an incident number (INC-2026-0007) is never skipped or reused.
//  * Server time is stamped by Firestore, never by the browser. The database rules refuse a client clock, and the
//    history is append-only in the rules.
//  * The REAL error of every refused write is logged to the console ([INCIDENTS]), so it can be sent back.

import { db } from '../firebase';
import {
  collection, deleteField, doc, getDocFromServer, onSnapshot, query, runTransaction, serverTimestamp,
  Timestamp, where, writeBatch,
  type DocumentSnapshot,
} from 'firebase/firestore';
import { stripUndefined } from '../lib/shared/clean';
import { counterDocId } from '../lib/shared/counters';
import { resolveSentinels, type Sentinel } from '../lib/shared/writes';
import {
  LEGACY_MESSAGE, canReport, prepareTransition, validateNewReport,
  type ActorLike, type GateContext, type IncidentDoc, type LogEntry, type StepFields,
} from '../lib/incidents/engine';
import { PRIVATE_COLLECTION, type StepId } from '../lib/incidents/model';
import { buildPrivateDoc, splitPrivate, type Injury } from '../lib/incidents/private';
import { buildNewReport, planTransitionWrite } from '../lib/incidents/writes';
import { planNotifications, type NotifyStep, type NotifyUser } from '../lib/incidents/notify';
import { writeNotifications } from './notificationService';

const toReport = (snap: DocumentSnapshot): IncidentDoc => ({ ...(snap.data() as object), id: snap.id } as unknown as IncidentDoc);

/** Swaps the pure sentinels for real Firestore values. */
const toFirestore = <T,>(v: T): T =>
  resolveSentinels(stripUndefined(v), (s: Sentinel) =>
    s.__sentinel === 'serverTimestamp' ? serverTimestamp()
    : s.__sentinel === 'timestamp' ? Timestamp.fromMillis(s.ms)
    : deleteField());

/** The real error goes to the console with what was being attempted; the person sees a plain sentence. */
export function logIncidentError(label: string, e: unknown, context: Record<string, unknown> = {}) {
  const err = e as { code?: string; message?: string };
  console.error(`[INCIDENTS] ${label} failed`, { code: err?.code, message: err?.message, ...context });
}

export function describeIncidentError(e: unknown): string {
  const code = (e as { code?: string })?.code;
  switch (code) {
    case 'permission-denied':
      return 'The database refused this change. Usual causes: someone else changed this report a moment ago (refresh and try again); '
        + 'your device clock is more than 10 minutes wrong; your role is not allowed to do this; or the latest Firestore rules have not been deployed.';
    case 'aborted': return 'Another change got in first. Refresh the report and try again.';
    case 'unavailable':
    case 'deadline-exceeded':
    case 'failed-precondition': return 'Could not reach the server. Incident changes need a live connection: check your internet and try again.';
    case 'not-found': return 'This report no longer exists.';
    case 'resource-exhausted': return 'The server is busy. Wait a moment and try again.';
    default: return 'Something went wrong while saving. Check your connection and try again. If it keeps happening, send the line starting [INCIDENTS] from the browser console to whoever maintains the app.';
  }
}

async function readReport(id: string): Promise<{ ok: true; report: IncidentDoc } | { ok: false; reason: string }> {
  const snap = await getDocFromServer(doc(db, 'reports', id));
  if (!snap.exists()) return { ok: false, reason: 'This report no longer exists.' };
  return { ok: true, report: toReport(snap) };
}

// ─── live list ────────────────────────────────────────────────────────────

export interface ListScope { orgId: string; projectIds: string[] | null }

/** A live list of the organisation's reports, scoped so the database rules can prove every document readable. */
export function subscribeIncidents(scope: ListScope, onData: (list: IncidentDoc[]) => void, onError: (e: unknown) => void): () => void {
  const constraints = [where('org_id', '==', scope.orgId)];
  if (scope.projectIds) {
    if (scope.projectIds.length === 0) { onData([]); return () => {}; }
    constraints.push(where('project_id', 'in', scope.projectIds.slice(0, 30)));
  }
  return onSnapshot(
    query(collection(db, 'reports'), ...constraints),
    snap => onData(snap.docs.map(d => ({ ...(d.data({ serverTimestamps: 'estimate' }) as object), id: d.id } as unknown as IncidentDoc))),
    e => { logIncidentError('live list', e, { orgId: scope.orgId }); onError(e); },
  );
}

// ─── create ───────────────────────────────────────────────────────────────

export interface CreateIncidentInput {
  actor: ActorLike;
  orgId: string;
  /** The fields of the reporting form. Anything the database does not accept is dropped. */
  content: Record<string, unknown>;
  status?: 'draft' | 'submitted';
  orgUsers?: NotifyUser[];
}
export type CreateOutcome = { ok: true; report: IncidentDoc } | { ok: false; reason: string };

export async function createIncident(req: CreateIncidentInput): Promise<CreateOutcome> {
  try {
    if (!canReport(req.actor)) return { ok: false, reason: `Your role (${req.actor.role}) cannot file reports.` };
    const checked = validateNewReport(req.content);
    if (checked.ok === false) return { ok: false, reason: checked.problems.join(' ') };

    // Who was injured and how is personal data: it leaves the report and goes into a private document of its own.
    const split = splitPrivate(checked.value);
    const now = Date.now();
    const year = new Date(now).getFullYear();
    const status = req.status ?? 'submitted';
    const ref = doc(collection(db, 'reports'));
    const counterRef = doc(db, 'counters', counterDocId('inc', req.orgId, year));

    await runTransaction(db, async tx => {
      const snap = await tx.get(counterRef);
      const n = (snap.exists() ? Number(snap.data().value) : 0) + 1;
      const built = buildNewReport({ orgId: req.orgId, actor: req.actor, content: split.content, status, year, n, now });
      if (snap.exists()) tx.update(counterRef, { value: n });
      else tx.set(counterRef, built.counter);
      tx.set(ref, toFirestore(built.report));
      // the same transaction: the report and its private injury document exist together or not at all
      if (split.injury) {
        tx.set(doc(db, PRIVATE_COLLECTION, ref.id), buildPrivateDoc({ orgId: req.orgId, projectId: String(split.content.project_id), reportId: ref.id, reporterId: req.actor.id, injury: split.injury }));
      }
    });

    const read = await readReport(ref.id);
    if (read.ok === false) return { ok: false, reason: read.reason };
    if (status === 'submitted') void notifyAfter(read.report, 'create', 'submitted', req.actor.id, req.orgUsers ?? []);
    return { ok: true, report: read.report };
  } catch (e) {
    logIncidentError('create report', e, { actor: { id: req.actor.id, role: req.actor.role }, orgId: req.orgId, projectId: req.content?.project_id });
    return { ok: false, reason: describeIncidentError(e) };
  }
}

// ─── private injury details ───────────────────────────────────────────────

export type InjuryRead =
  | { state: 'ready'; injury: Injury }
  | { state: 'none' }
  | { state: 'restricted' }
  | { state: 'error'; reason: string };

/** Reads a report's private injury document. The database decides who may: a refusal means "restricted", not a fault. */
export async function readInjuryDetails(reportId: string): Promise<InjuryRead> {
  try {
    const snap = await getDocFromServer(doc(db, PRIVATE_COLLECTION, reportId));
    if (!snap.exists()) return { state: 'none' };
    const raw = (snap.data() as { injury?: unknown }).injury;
    const injury: Injury = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') injury[k] = v;
    return { state: 'ready', injury };
  } catch (e) {
    if ((e as { code?: string })?.code === 'permission-denied') return { state: 'restricted' };
    logIncidentError('read injury details', e, { reportId });
    return { state: 'error', reason: describeIncidentError(e) };
  }
}

// ─── steps ────────────────────────────────────────────────────────────────

export interface StepRequest {
  reportId: string;
  step: StepId;
  actor: ActorLike;
  note?: string;
  justification?: string;
  fields?: StepFields;
  /** Linked actions and RCA records, for the gates. */
  context?: GateContext;
  orgUsers?: NotifyUser[];
}

export type StepOutcome =
  | { ok: true; report: IncidentDoc; log: LogEntry; override: boolean }
  | { ok: false; reason: string };

export async function performIncidentStep(req: StepRequest): Promise<StepOutcome> {
  let statusBefore: string | undefined;
  try {
    const read = await readReport(req.reportId);
    if (read.ok === false) return { ok: false, reason: read.reason };
    const report = read.report;
    statusBefore = report.status;
    if (!report.number) return { ok: false, reason: LEGACY_MESSAGE };

    const result = prepareTransition({
      doc: report, step: req.step, actor: req.actor, now: Date.now(),
      note: req.note, justification: req.justification, fields: req.fields, context: req.context,
    });
    if (result.ok === false) return { ok: false, reason: result.reason };

    const plan = planTransitionWrite(report, result);
    const batch = writeBatch(db);
    batch.update(doc(db, 'reports', report.id), toFirestore(plan.update) as Record<string, unknown>);
    await batch.commit();

    const fresh = await readReport(report.id);
    const updated = fresh.ok ? fresh.report : ({ ...report, status: result.to } as IncidentDoc);
    void notifyAfter(updated, req.step, result.to, req.actor.id, req.orgUsers ?? [], req.note, report.investigator_id);
    return { ok: true, report: updated, log: result.log, override: result.override };
  } catch (e) {
    logIncidentError(`step "${req.step}"`, e, { reportId: req.reportId, from: statusBefore, actor: { id: req.actor.id, role: req.actor.role } });
    return { ok: false, reason: describeIncidentError(e) };
  }
}

// ─── notifications ────────────────────────────────────────────────────────

/** Best effort: a failed notification never fails the step. */
export async function notifyAfter(
  report: IncidentDoc, step: NotifyStep, to: IncidentDoc['status'], actorId: string, users: NotifyUser[],
  note?: string, prevInvestigatorId?: string,
): Promise<void> {
  try {
    const plan = planNotifications({
      report, step, to: to as Parameters<typeof planNotifications>[0]['to'], actorId, users, note, prevInvestigatorId,
    });
    await writeNotifications(plan);
  } catch (e) {
    console.error('[INCIDENTS] notification failed:', e);
  }
}
