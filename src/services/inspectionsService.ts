// Firestore side of the inspections system (the `inspections` collection: inspections, audits and quick checks). All
// the decisions (who may do what, what is valid, what a score is) live in src/lib/inspections; this file only reads
// and writes.
//
// Rules of the road (the same as the permit, action and incident services):
//  * Every step re-reads the record FROM THE SERVER first, so a stale screen can never act on an old copy.
//  * Creating a record is ONE transaction: the yearly counter of its kind is read and bumped, and the record is written
//    with it, so a number (INS-2026-0007) is never skipped or reused.
//  * Server time is stamped by Firestore, never by the browser. The database rules refuse a client clock, and the
//    history is append-only in the rules.
//  * Saving answers and findings is a PLAIN write (one dotted path per answer) decided from the copy the screen holds, so
//    an inspector with no signal keeps working: Firestore queues the write and sends it when the connection is back.
//    Submitting, reviewing and closing need a connection (they read the server first).
//  * Findings become corrective actions when a record is submitted or completed, ONE COMMIT PER ACTION: the database only
//    accepts a counter that moves by exactly one in a commit, so three actions cannot share one. Before making an action
//    the service looks for one that already exists for that finding, so a submission that stopped half way is finished by
//    trying again, never duplicated.
//  * The REAL error of every refused write is logged to the console ([INSPECTIONS]), so it can be sent back.

import { db } from '../firebase';
import {
  collection, deleteField, doc, getDocFromServer, getDocs, onSnapshot, query, runTransaction, serverTimestamp,
  Timestamp, updateDoc, waitForPendingWrites, where, writeBatch,
  type DocumentSnapshot,
} from 'firebase/firestore';
import { stripUndefined } from '../lib/shared/clean';
import { counterDocId as sharedCounterDocId } from '../lib/shared/counters';
import { resolveSentinels, type Sentinel } from '../lib/shared/writes';
import {
  LEGACY_MESSAGE, canCreate, prepareTransition, validateNewInspection, validateSave,
  type ActorLike, type Context, type Finding, type InspectionDoc, type LogEntry, type SaveNext, type StepFields,
} from '../lib/inspections/engine';
import { counterDocId, kindOf, type Kind, type Stage, type StepId } from '../lib/inspections/model';
import { buildNewInspection, planFindingActions, planSaveWrite, planTransitionWrite, type FindingLinks } from '../lib/inspections/writes';
import { planNotifications, type NotifyStep, type NotifyUser } from '../lib/inspections/notify';
import type { ActionDoc } from '../lib/actions/engine';
import { notifyAfter as notifyActionAfter } from './actionsService';
import { writeNotifications } from './notificationService';

const toInspection = (snap: DocumentSnapshot): InspectionDoc => ({ ...(snap.data() as object), id: snap.id } as unknown as InspectionDoc);

/** Swaps the pure sentinels for real Firestore values. */
const toFirestore = <T,>(v: T): T =>
  resolveSentinels(stripUndefined(v), (s: Sentinel) =>
    s.__sentinel === 'serverTimestamp' ? serverTimestamp()
    : s.__sentinel === 'timestamp' ? Timestamp.fromMillis(s.ms)
    : deleteField());

/** What the engine needs to know about people: who they are, to check a new conductor. */
const contextOf = (users?: NotifyUser[]): Context => ({
  people: Object.fromEntries((users ?? []).map(u => [u.id, { role: u.role, org_id: u.org_id, status: u.status }])),
});

/** The real error goes to the console with what was being attempted; the person sees a plain sentence. */
export function logInspectionError(label: string, e: unknown, context: Record<string, unknown> = {}) {
  const err = e as { code?: string; message?: string };
  console.error(`[INSPECTIONS] ${label} failed`, { code: err?.code, message: err?.message, ...context });
}

export function describeInspectionError(e: unknown): string {
  const code = (e as { code?: string })?.code;
  switch (code) {
    case 'permission-denied':
      return 'The database refused this change. Usual causes: someone else changed this record a moment ago (refresh and try again); '
        + 'your device clock is more than 10 minutes wrong; your role is not allowed to do this; or the latest Firestore rules have not been deployed.';
    case 'aborted': return 'Another change got in first. Refresh the record and try again.';
    case 'unavailable':
    case 'deadline-exceeded':
    case 'failed-precondition': return 'Could not reach the server. Submitting, reviewing and closing need a live connection: check your internet and try again. Answers you saved are kept on this device.';
    case 'not-found': return 'This record no longer exists.';
    case 'resource-exhausted': return 'The server is busy. Wait a moment and try again.';
    default: return 'Something went wrong while saving. Check your connection and try again. If it keeps happening, send the line starting [INSPECTIONS] from the browser console to whoever maintains the app.';
  }
}

async function readInspection(id: string): Promise<{ ok: true; inspection: InspectionDoc } | { ok: false; reason: string }> {
  const snap = await getDocFromServer(doc(db, 'inspections', id));
  if (!snap.exists()) return { ok: false, reason: 'This record no longer exists.' };
  return { ok: true, inspection: toInspection(snap) };
}

// ─── live list ────────────────────────────────────────────────────────────

export interface ListScope { orgId: string; projectIds: string[] | null }

/** A live list of the organisation's records (old ones too: the screen tells them apart), scoped so the database rules can prove every document readable. */
export function subscribeInspections(scope: ListScope, onData: (list: InspectionDoc[]) => void, onError: (e: unknown) => void): () => void {
  const constraints = [where('org_id', '==', scope.orgId)];
  if (scope.projectIds) {
    if (scope.projectIds.length === 0) { onData([]); return () => {}; }
    constraints.push(where('project_id', 'in', scope.projectIds.slice(0, 30)));
  }
  return onSnapshot(
    query(collection(db, 'inspections'), ...constraints),
    snap => onData(snap.docs.map(d => ({ ...(d.data({ serverTimestamps: 'estimate' }) as object), id: d.id } as unknown as InspectionDoc))),
    e => { logInspectionError('live list', e, { orgId: scope.orgId }); onError(e); },
  );
}

// ─── create ───────────────────────────────────────────────────────────────

export interface CreateInspectionInput {
  actor: ActorLike;
  orgId: string;
  /** The fields of the form (kind, title, project, checklist items, due date, conductor, ...). Anything the database does not accept is dropped. */
  content: Record<string, unknown>;
  /** Planned for a day (the default), or started at once. A quick check is always started at once. */
  status?: Extract<Stage, 'scheduled' | 'in_progress'>;
  orgUsers?: NotifyUser[];
}
export type CreateOutcome = { ok: true; inspection: InspectionDoc } | { ok: false; reason: string };

export async function createInspection(req: CreateInspectionInput): Promise<CreateOutcome> {
  try {
    const wanted = kindOf(req.content as { kind?: unknown });
    if (!canCreate(wanted, req.actor)) return { ok: false, reason: `Your role (${req.actor.role}) cannot create this kind of record.` };
    const stage: Extract<Stage, 'scheduled' | 'in_progress'> = req.status ?? (wanted === 'quick' ? 'in_progress' : 'scheduled');
    const checked = validateNewInspection(req.content as Record<string, any>, stage, req.actor, contextOf(req.orgUsers));
    if (checked.ok === false) return { ok: false, reason: checked.problems.join(' ') };

    const kind = checked.value.kind as Kind;
    const now = Date.now();
    const year = new Date(now).getFullYear();
    const ref = doc(collection(db, 'inspections'));
    const counterRef = doc(db, 'counters', counterDocId(kind, req.orgId, year));

    await runTransaction(db, async tx => {
      const snap = await tx.get(counterRef);
      const n = (snap.exists() ? Number(snap.data().value) : 0) + 1;
      const built = buildNewInspection({ orgId: req.orgId, actor: req.actor, content: checked.value, status: stage, year, n, now });
      const { docId: _docId, ...counter } = built.counter; // the document id is the path, not a field
      if (snap.exists()) tx.update(counterRef, { value: n });
      else tx.set(counterRef, counter);
      tx.set(ref, toFirestore(built.inspection));
    });

    const read = await readInspection(ref.id);
    if (read.ok === false) return { ok: false, reason: read.reason };
    void notifyAfter(read.inspection, 'create', req.actor.id, req.orgUsers ?? []);
    return { ok: true, inspection: read.inspection };
  } catch (e) {
    logInspectionError('create record', e, { actor: { id: req.actor.id, role: req.actor.role }, orgId: req.orgId, projectId: req.content?.project_id, kind: req.content?.kind });
    return { ok: false, reason: describeInspectionError(e) };
  }
}

// ─── saving answers and findings (works offline) ──────────────────────────

export interface SaveRequest {
  /** The copy the screen holds (the live list keeps it current, pending writes included). No server read: that would fail offline. */
  doc: InspectionDoc;
  actor: ActorLike;
  next: SaveNext;
}
export type SaveOutcome =
  | {
      ok: true;
      /** False when nothing differed from what is already saved: nothing was written. */
      changed: boolean;
      /** Settles to true once the server has the write, to false if the server refused it. Offline it waits for the connection. */
      synced: Promise<boolean>;
    }
  | { ok: false; reason: string };

/** Decides at once from the copy in hand and queues one plain write; it does not wait for the server. */
export function saveInspection(req: SaveRequest): SaveOutcome {
  try {
    const checked = validateSave(req.doc, req.actor, req.next);
    if (checked.ok === false) return { ok: false, reason: checked.reason };
    const plan = planSaveWrite(req.doc, checked);
    if (!plan.changed) return { ok: true, changed: false, synced: Promise.resolve(true) };
    const id = req.doc.id as string;
    const synced = Promise.resolve(updateDoc(doc(db, 'inspections', id), toFirestore(plan.update) as Record<string, unknown>)).then(
      () => true,
      e => { logInspectionError('save answers', e, { inspectionId: id, actor: { id: req.actor.id, role: req.actor.role } }); return false; },
    );
    return { ok: true, changed: true, synced };
  } catch (e) {
    logInspectionError('save answers', e, { inspectionId: req.doc?.id });
    return { ok: false, reason: describeInspectionError(e) };
  }
}

// ─── steps ────────────────────────────────────────────────────────────────

export interface StepRequest {
  inspectionId: string;
  step: StepId;
  actor: ActorLike;
  note?: string;
  justification?: string;
  fields?: StepFields;
  orgUsers?: NotifyUser[];
  /** How long to wait for this device's unsent writes (tests shorten it). */
  syncWaitMs?: number;
}

export type StepOutcome =
  | { ok: true; inspection: InspectionDoc; log: LogEntry; override: boolean; actions: Array<{ id: string; number: string }> }
  | { ok: false; reason: string };

type Raised = {
  ok: true;
  links: FindingLinks;
  /** Only the actions made by THIS attempt (an action found from an earlier attempt is linked, not made again). */
  created: Array<{ id: string; action: Record<string, unknown> }>;
} | { ok: false; reason: string };

/** An action already raised for this finding of this record (a submission that stopped half way), if there is one. */
async function findActionFor(rec: InspectionDoc, findingId: string): Promise<{ action_id: string; action_ref: string } | null> {
  const snap = await getDocs(query(
    collection(db, 'actions'),
    where('org_id', '==', rec.org_id),
    where('project_id', '==', rec.project_id),
    where('source.id', '==', rec.id),
    where('source.item', '==', findingId),
  ));
  const hit = snap.docs.find(d => !!(d.data() as { number?: unknown })?.number);
  return hit ? { action_id: hit.id, action_ref: String((hit.data() as { number: unknown }).number) } : null;
}

/**
 * Turns each finding that has no action into one, one commit each (counter +1 and the action together). An action that
 * already exists for a finding is linked instead of made again. Nothing is written to the record here: the links go in
 * with the step itself.
 */
async function raiseFindingActions(rec: InspectionDoc, findings: Finding[], actor: ActorLike, now: number, progress: { made: number }): Promise<Raised> {
  const links: FindingLinks = {};
  const created: Array<{ id: string; action: Record<string, unknown> }> = [];
  if (findings.length === 0) return { ok: true, links, created };
  const year = new Date(now).getFullYear();
  const orgId = rec.org_id as string;
  for (const f of findings) {
    const existing = await findActionFor(rec, f.id);
    if (existing) { links[f.id] = existing; continue; }
    const ref = doc(collection(db, 'actions'));
    const counterRef = doc(db, 'counters', sharedCounterDocId('act', orgId, year));
    const out: { failure?: string; made?: { id: string; action: Record<string, unknown> }; link?: { action_id: string; action_ref: string } } = {};
    await runTransaction(db, async tx => {
      out.failure = undefined; out.made = undefined; out.link = undefined; // a retried transaction starts clean
      const snap = await tx.get(counterRef);
      const n = (snap.exists() ? Number(snap.data().value) : 0) + 1;
      const plan = planFindingActions({ doc: rec, actor, findings: [f], year, startN: n, ids: [ref.id], now });
      if (plan.ok === false) { out.failure = plan.reason; return; }
      if (snap.exists()) tx.update(counterRef, { value: n });
      else tx.set(counterRef, { org_id: orgId, year, value: n });
      tx.set(ref, toFirestore(plan.actions[0].action));
      out.made = plan.actions[0];
      out.link = plan.links[f.id];
    });
    if (out.failure) return { ok: false, reason: out.failure };
    if (!out.made || !out.link) return { ok: false, reason: 'An action could not be made for a finding.' };
    created.push(out.made);
    progress.made = created.length; // kept even if a later action throws, so the person is told what already exists
    links[f.id] = out.link;
  }
  return { ok: true, links, created };
}

export const NOT_SYNCED = 'Changes made on this device have not reached the server yet. Check the connection, then try again.';

/** A step is decided on the server's copy, so it waits until the server has what this device wrote. */
function writesSent(ms: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
    waitForPendingWrites(db).then(() => done(true), () => done(false));
  });
}

export async function performInspectionStep(req: StepRequest): Promise<StepOutcome> {
  let statusBefore: string | undefined;
  const progress = { made: 0 };
  try {
    if (!(await writesSent(req.syncWaitMs ?? 8000))) return { ok: false, reason: NOT_SYNCED };
    const read = await readInspection(req.inspectionId);
    if (read.ok === false) return { ok: false, reason: read.reason };
    const rec = read.inspection;
    statusBefore = rec.status;
    if (!rec.number) return { ok: false, reason: LEGACY_MESSAGE };

    const now = Date.now();
    const result = prepareTransition({
      doc: rec, step: req.step, actor: req.actor, now,
      note: req.note, justification: req.justification, fields: req.fields, context: contextOf(req.orgUsers),
    });
    if (result.ok === false) return { ok: false, reason: result.reason };

    const raised = await raiseFindingActions(rec, result.actions, req.actor, now, progress);
    if (raised.ok === false) return { ok: false, reason: raised.reason + (progress.made > 0 ? ` ${progress.made} action${progress.made === 1 ? ' was' : 's were'} already raised for its findings; trying again finishes it without making them twice.` : '') };

    const plan = planTransitionWrite(rec, result, raised.links);
    const batch = writeBatch(db);
    batch.update(doc(db, 'inspections', rec.id as string), toFirestore(plan.update) as Record<string, unknown>);
    await batch.commit();

    const fresh = await readInspection(rec.id as string);
    const updated = fresh.ok ? fresh.inspection : ({ ...rec, status: result.to } as InspectionDoc);
    void notifyAfter(updated, req.step, req.actor.id, req.orgUsers ?? [], req.note, rec.conductor_id);
    for (const c of raised.created) void notifyActionAfter({ ...c.action, id: c.id } as unknown as ActionDoc, 'create', 'OPEN', req.actor.id, (req.orgUsers ?? []) as never);
    return { ok: true, inspection: updated, log: result.log, override: result.override, actions: raised.created.map(c => ({ id: c.id, number: String(c.action.number) })) };
  } catch (e) {
    logInspectionError(`step "${req.step}"`, e, { inspectionId: req.inspectionId, from: statusBefore, actor: { id: req.actor.id, role: req.actor.role }, actionsMadeBeforeFailing: progress.made });
    const retry = progress.made > 0 ? ` ${progress.made} action${progress.made === 1 ? ' was' : 's were'} already raised for its findings; trying again finishes it without making them twice.` : '';
    return { ok: false, reason: describeInspectionError(e) + retry };
  }
}

// ─── notifications ────────────────────────────────────────────────────────

/** Best effort: a failed notification never fails the step. */
export async function notifyAfter(
  inspection: InspectionDoc, step: NotifyStep, actorId: string, users: NotifyUser[], note?: string, prevConductorId?: string,
): Promise<void> {
  try {
    const plan = planNotifications({
      inspection: {
        id: inspection.id, org_id: inspection.org_id as string, project_id: inspection.project_id, number: inspection.number,
        kind: inspection.kind, title: inspection.title, conductor_id: inspection.conductor_id, creator_id: inspection.creator_id,
      },
      step, actorId, users, note, prevConductorId,
    });
    await writeNotifications(plan);
  } catch (e) {
    console.error('[INSPECTIONS] notification failed:', e);
  }
}
