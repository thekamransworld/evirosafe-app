// A read-only copy of the database into files, with every outside effect (reading, writing files) behind `io`, so the tests
// can drive it against an in-memory database. The command-line wrapper is scripts/backup.mjs. Nothing here runs on import,
// and nothing here changes the database: `io` has no database write at all.
//
// Each collection is copied, or named as left out with the reason, or FAILED. One failure makes the backup incomplete, and
// the screen and manifest.json say so. manifest.json is written last: a folder without it is not a backup.
import path from 'node:path';
import { collectionsInRules, describeSignInError, looksLikeEmail } from './org-footprint-lib.mjs';
export { collectionsInRules, describeSignInError, looksLikeEmail };

/** Left out, and why. The rules do not let the platform ADMIN list these (tests/backup.test.ts checks that against the rules). */
export const NOT_INCLUDED = {
  ptw_public: 'the public copy behind each permit QR code (the permit itself is in ptws)',
  certificate_verifications: 'the public copy behind each certificate code',
  notifications: 'each person can read only their own; they are alerts, not records',
  users_by_uid: 'sign-in pointers: each person can read only their own; they repeat fields held in users',
};
/** Read one document at a time: the private half of a report by the report's ID (as the app does), a counter by its ID. */
export const BY_ID = ['report_private', 'counters'];
export const COUNTER_KINDS = ['act', 'aud', 'chk', 'inc', 'ins', 'ptw'];
export const FIRST_YEAR = 2024;
const CONCURRENCY = 8;

export function parseArgs(argv) {
  const a = { email: '', out: '', help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) { a.errors.push(`${k} needs a value`); return ''; } return v; };
    if (k === '--help' || k === '-h') a.help = true;
    else if (k === '--email') a.email = val();
    else if (k === '--out') a.out = val();
    else a.errors.push(`unknown option ${k}`);
  }
  if (a.email && !looksLikeEmail(a.email)) a.errors.push(`"${a.email}" is not an email address.`);
  return a;
}

/** Is `child` the folder `parent` or somewhere under it? `p` is node's path, or path.win32 / path.posix in a test. */
export function isInside(parent, child, p = path) {
  const rel = p.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}

const two = n => String(n).padStart(2, '0');
/** Local time, and nothing Windows refuses in a folder name. */
export const folderName = d => `backup-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;

/**
 * A database value as JSON that loses nothing. The database's own types are tagged with `__type__`, a field name the database
 * reserves, so no real record can be mistaken for a tag. A type this does not know stops the collection: a silently mangled
 * value would be found only on the day the backup is needed.
 */
export function encodeValue(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : { __type__: 'number', value: String(v) };
  if (Array.isArray(v)) return v.map(encodeValue);
  if (typeof v === 'object') {
    if (typeof v.toDate === 'function' && typeof v.seconds === 'number') return { __type__: 'timestamp', seconds: v.seconds, nanoseconds: v.nanoseconds, utc: v.toDate().toISOString() };
    if (typeof v.toBase64 === 'function') return { __type__: 'bytes', base64: v.toBase64() };
    if (typeof v.path === 'string' && v.firestore) return { __type__: 'reference', path: v.path };
    if (typeof v.isEqual === 'function' && typeof v.latitude === 'number') return { __type__: 'geopoint', latitude: v.latitude, longitude: v.longitude };
    const proto = Object.getPrototypeOf(v);
    if (proto === Object.prototype || proto === null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encodeValue(x)]));
  }
  throw new Error(`unknown kind of value (${v?.constructor?.name || typeof v})`);
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const why = e => (e && e.code) || String((e && e.message) || e);
const toFile = docs => JSON.stringify(docs.map(d => ({ id: d.id, data: encodeValue(d.data) })), null, 2);

/**
 * Copies the database.
 * @param io { log, projectId, now(), getPointer(uid), listCollections(), list(collection), get(collection, id), createFolder(name), write(file, text) }
 *           list returns [{ id, data }] and get returns { id, data } or null. Both must ask the SERVER and throw when they
 *           cannot: an answer from a local cache would look like a complete backup and be empty.
 */
export async function runBackup({ uid, email, io }) {
  const log = m => io.log(m);
  const pointer = await io.getPointer(uid);
  if (pointer?.role !== 'ADMIN') {
    log(`\nStopped: this needs the platform ADMIN login (yours: ${pointer?.role || 'no user record'}). Another role would copy only part of the data.`);
    return { exitCode: 1, complete: false, folder: '' };
  }

  const all = await io.listCollections();
  const started = io.now();
  const folder = await io.createFolder(folderName(started));
  log(`Signed in as ${email} (ADMIN). Project ${io.projectId}. The database is only read.`);

  const counts = {};
  const failed = {};
  const save = async (name, docs) => { await io.write(`${name}.json`, toFile(docs)); counts[name] = docs.length; };

  const listed = {};
  for (const name of all.filter(c => !(c in NOT_INCLUDED) && !BY_ID.includes(c))) {
    try { const docs = await io.list(name); await save(name, docs); listed[name] = docs; } catch (e) { failed[name] = why(e); }
  }

  const byId = async (name, ids) => {
    const docs = [];
    let refused = 0;
    let reason = '';
    await mapLimit(ids, CONCURRENCY, async id => {
      try { const d = await io.get(name, id); if (d) docs.push(d); } catch (e) { refused++; reason = why(e); }
    });
    docs.sort((a, b) => (a.id < b.id ? -1 : 1));
    try { await save(name, docs); } catch (e) { failed[name] = why(e); return; }
    if (refused) failed[name] = `${refused} of ${ids.length} could not be read (${reason})`;
  };
  if (listed.reports) await byId('report_private', listed.reports.map(r => r.id));
  else failed.report_private = 'not asked for, because the reports could not be read';
  if (listed.organizations) {
    const ids = [];
    for (const o of listed.organizations) for (const k of COUNTER_KINDS) for (let y = FIRST_YEAR; y <= started.getFullYear() + 1; y++) ids.push(`${k}_${o.id}_${y}`);
    await byId('counters', ids);
  } else failed.counters = 'not asked for, because the organisations could not be read';

  const documents = Object.values(counts).reduce((s, n) => s + n, 0);
  const complete = Object.keys(failed).length === 0;
  await io.write('manifest.json', JSON.stringify({ app: 'EviroSafe', project: io.projectId, takenAt: started.toISOString(), complete, documents, collections: counts, notIncluded: NOT_INCLUDED, failed }, null, 2));

  log('');
  for (const [name, n] of Object.entries(counts).sort()) if (n) log(`  ${name} ${'.'.repeat(Math.max(2, 34 - name.length))} ${n}`);
  log(`\nLeft out by design: ${Object.keys(NOT_INCLUDED).join(', ')} (reasons in manifest.json). Photos are links, not files.`);
  if (!complete) {
    log(`\nFAILED: ${Object.entries(failed).map(([n, r]) => `${n} (${r})`).join(', ')}`);
    log('BACKUP INCOMPLETE. Do not delete anything on the strength of it.');
  } else log(`\nBackup complete: ${documents} documents.`);
  log(`Folder: ${folder}`);
  log('These files hold personal and injury data: keep them off shared drives and out of any zip you upload.');
  return { exitCode: complete ? 0 : 1, complete, folder };
}
