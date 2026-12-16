// An in-memory stand-in for the parts of firebase/firestore that ptwService
// uses. Every write is judged by the GENERATED PTW rules (via the rules
// interpreter) before it is applied, so the service code runs against the
// same rules the database will use.
import { Ts, World, type Op } from './rulesSim';
import { applyUpdate, resolveSentinels, type Sentinel } from '../../src/lib/ptw/writes';

export const Timestamp = { fromMillis: (ms: number) => new Ts(ms) };
export const serverTimestamp = () => ({ __sentinel: 'serverTimestamp' as const });
export const deleteField = () => ({ __sentinel: 'deleteField' as const });

/** Test control panel: set `world`, `uid` and `serverNow` before calling the service. */
export const fake = {
  world: null as unknown as World,
  uid: null as string | null,
  serverNow: 0,
  notifications: [] as any[],
  /** Notification writes the generated rules refused (should stay empty). */
  deniedNotifications: [] as Array<{ data: any; why: string }>,
  lastDenied: null as null | { path: string; why: string },
  commits: 0,
  autoId: 0,
  /** Set to a promise that has not settled to model writes the server does not have yet. */
  unsent: null as Promise<void> | null,
};
export async function waitForPendingWrites(_db: unknown) { if (fake.unsent) await fake.unsent; }

interface Ref { path: string; id: string; kind: 'doc' | 'col' }
const docRef = (path: string): Ref => ({ path, id: path.split('/').pop() as string, kind: 'doc' });

export function collection(_db: unknown, path: string): Ref { return { path: `/${path}`, id: path, kind: 'col' }; }
export function doc(parent: any, ...segs: string[]): Ref {
  if (parent && parent.kind === 'col') return docRef(`${parent.path}/auto${++fake.autoId}_${'x'.repeat(14)}`);
  return docRef('/' + segs.join('/'));
}

const snap = (r: Ref) => {
  const data = fake.world.docs[r.path];
  return { id: r.id, exists: () => data !== undefined, data: () => data };
};
export type DocumentSnapshot = ReturnType<typeof snap>;
export async function getDocFromServer(r: Ref) {
  // Direct reads are judged by the rules only for the private injury documents, whose read rule uses nothing but
  // the generated helpers. The other collections' read rules use hand-written helpers the simulator does not have.
  if (r.path.startsWith('/report_private/') && !fake.world.canRead(fake.uid, r.path, fake.serverNow)) throw denied();
  return snap(r);
}

// Constraints that only shape a query's order or size: nothing here runs a live query with them, so they are inert.
export const orderBy = (field: string, dir: string = 'asc') => ({ kind: 'orderBy', field, dir });
export const limit = (n: number) => ({ kind: 'limit', n });
export const where = (field: string, op: string, value: unknown) => ({ field, op, value });
export const query = (col: Ref, ...constraints: Array<{ field: string; op: string; value: unknown }>) => ({ col, constraints });
export async function getDocs(q: { col: Ref; constraints: Array<{ field: string; op: string; value: unknown }> }) { return getDocsFromServer(q); }
/** A field of a document, following dotted paths ("source.id") like a real query does. */
const valueAt = (data: unknown, field: string): unknown => field.split('.').reduce<any>((v, k) => (v === null || v === undefined ? undefined : v[k]), data);
export async function getDocsFromServer(q: { col: Ref; constraints: Array<{ field: string; op: string; value: unknown }> }) {
  const prefix = `${q.col.path}/`;
  const docs = Object.entries(fake.world.docs)
    .filter(([path, data]) => path.startsWith(prefix) && q.constraints.every(c => {
      if (c.op !== '==') throw new Error(`fake firestore: operator ${c.op} not supported`);
      return valueAt(data, c.field) === c.value;
    }))
    .map(([path, data]) => ({ id: path.split('/').pop() as string, data: () => data }));
  return { docs, empty: docs.length === 0, size: docs.length };
}

const resolveFake = (s: Sentinel) => (s.__sentinel === 'serverTimestamp' ? new Ts(fake.serverNow) : undefined);

function deepMerge(base: any, patch: any): any {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch) || patch instanceof Ts) return patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) out[k] = deepMerge(out[k], v);
  return out;
}

type Queued = { kind: 'set' | 'update' | 'delete'; ref: Ref; data?: any; merge?: boolean };

function denied(): Error {
  return Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
}

function commit(queue: Queued[]) {
  if (queue.length === 0) return; // a transaction that only read writes nothing
  // Work out each document's post-write state, in order, so later ops see earlier ones.
  const ops: Op[] = [];
  const staged: Record<string, any> = { ...fake.world.docs };
  for (const q of queue) {
    const before = staged[q.ref.path];
    if (q.kind === 'delete') { ops.push({ kind: 'delete', path: q.ref.path }); delete staged[q.ref.path]; continue; }
    if (q.kind === 'update') {
      if (before === undefined) throw Object.assign(new Error('No document to update'), { code: 'not-found' });
      const after = applyUpdate(before, q.data, resolveFake);
      ops.push({ kind: 'update', path: q.ref.path, data: after }); staged[q.ref.path] = after; continue;
    }
    const resolved = resolveSentinels(q.data, resolveFake);
    const after = q.merge && before !== undefined ? deepMerge(before, resolved) : resolved;
    ops.push({ kind: 'set', path: q.ref.path, data: after }); staged[q.ref.path] = after;
  }
  fake.commits++;
  const res = fake.world.commit(fake.uid, ops, fake.serverNow);
  if (res.ok === false) { fake.lastDenied = { path: res.op.path, why: res.why }; throw denied(); }
}

/** A plain write (what an offline save uses): judged by the rules like any other, applied at once. */
export async function updateDoc(ref: Ref, data: any) { commit([{ kind: 'update', ref, data }]); }
/** A plain write of a whole document, judged by the rules like any other. */
export async function setDoc(ref: Ref, data: any, opts?: { merge?: boolean }) { commit([{ kind: 'set', ref, data, merge: opts?.merge }]); }
/** A plain read of one document. */
export async function getDoc(r: Ref) { return getDocFromServer(r); }

export function writeBatch(_db: unknown) {
  const queue: Queued[] = [];
  return {
    update: (ref: Ref, data: any) => { queue.push({ kind: 'update', ref, data }); },
    set: (ref: Ref, data: any, opts?: { merge?: boolean }) => { queue.push({ kind: 'set', ref, data, merge: opts?.merge }); },
    delete: (ref: Ref) => { queue.push({ kind: 'delete', ref }); },
    commit: async () => commit(queue),
  };
}

export async function runTransaction<T>(_db: unknown, fn: (tx: any) => Promise<T>): Promise<T> {
  const queue: Queued[] = [];
  const tx = {
    get: async (ref: Ref) => snap(ref),
    update: (ref: Ref, data: any) => { queue.push({ kind: 'update', ref, data }); },
    set: (ref: Ref, data: any, opts?: { merge?: boolean }) => { queue.push({ kind: 'set', ref, data, merge: opts?.merge }); },
    delete: (ref: Ref) => { queue.push({ kind: 'delete', ref }); },
  };
  const out = await fn(tx);
  commit(queue);
  return out;
}

/**
 * Notifications are judged by the generated COMMON rules like every other write, then recorded so tests
 * can inspect what was written. A refused notification is recorded in `fake.deniedNotifications`.
 */
export async function addDoc(col: Ref, data: any) {
  const path = `${col.path}/n${++fake.autoId}`; // a fresh id every time (tests reset the arrays)
  const resolved = resolveSentinels(data, resolveFake);
  if (col.id !== 'notifications') { fake.world.docs[path] = resolved; return docRef(path); }
  const res = fake.world.commit(fake.uid, [{ kind: 'set', path, data: resolved }], fake.serverNow);
  if (res.ok === false) { fake.deniedNotifications.push({ data: resolved, why: res.why }); throw denied(); }
  fake.notifications.push(resolved);
  return docRef(path);
}

/**
 * A live query that delivers the current matching documents once and returns an unsubscribe function.
 * Supports `==` and `in`, like the real constraints the screens use.
 */
export function onSnapshot(
  q: { col: Ref; constraints: Array<{ field: string; op: string; value: unknown }> },
  onNext: (s: { docs: Array<{ id: string; data: () => any }> }) => void,
  _onError?: (e: unknown) => void,
) {
  const prefix = `${q.col.path}/`;
  const docs = Object.entries(fake.world.docs)
    .filter(([path, data]) => path.startsWith(prefix) && q.constraints.every(c => {
      const v = valueAt(data, c.field);
      if (c.op === '==') return v === c.value;
      if (c.op === 'in') return (c.value as unknown[]).includes(v);
      throw new Error(`fake firestore: operator ${c.op} not supported`);
    }))
    .map(([path, data]) => ({ id: path.split('/').pop() as string, data: () => data }));
  onNext({ docs });
  return () => {};
}
