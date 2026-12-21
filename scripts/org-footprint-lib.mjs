// The read-only report of what hangs off each organisation, with every outside effect (sign-in, reading) behind `io`, so the
// tests can drive it against an in-memory database. The command-line wrapper is scripts/org-footprint.mjs. Nothing here runs
// on import, and nothing here writes: `io` has no write at all.
import { describeSignInError, looksLikeEmail } from './upgrade-incidents-lib.mjs';
export { describeSignInError, looksLikeEmail };

/** Collections the scan leaves out: the organisations themselves, and the pointers (the app cannot read other people's). */
export const SKIPPED = ['organizations', 'users_by_uid'];
/** Firestore's `not-in` takes at most ten values; with more organisations than that the leftover check is skipped. */
export const NOT_IN_LIMIT = 10;
const LIST_MAX = 25;
const CONCURRENCY = 8;

export function parseArgs(argv) {
  const a = { email: '', keep: [], help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) { a.errors.push(`${k} needs a value`); return ''; } return v; };
    if (k === '--help' || k === '-h') a.help = true;
    else if (k === '--email') a.email = val();
    else if (k === '--keep') { const v = val(); if (v) a.keep.push(v); }
    else a.errors.push(`unknown option ${k}`);
  }
  if (a.email && !looksLikeEmail(a.email)) {
    a.errors.push(`"${a.email}" is not an email address. Type the email you sign in to EviroSafe with, for example name@company.com (not the words in the instructions).`);
  }
  return a;
}

/** The top-level collections the rules name: `match /name/{id} {` directly inside `match /databases/{database}/documents {`. */
export function collectionsInRules(rulesText) {
  const text = String(rulesText).replace(/\/\/[^\n]*/g, '');
  const names = new Set();
  const re = /match\s+\/(\w+)\/\{\w+\}\s*\{|[{}]/g;
  let depth = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m[0] === '{') depth++;
    else if (m[0] === '}') depth--;
    else { if (depth === 2) names.add(m[1]); depth++; }
  }
  return [...names].sort();
}

/** A date for a person to read, from whatever the record holds: an ISO string, milliseconds, or a Firestore timestamp. */
export function dateText(v) {
  try {
    let d = null;
    if (v && typeof v.toDate === 'function') d = v.toDate();
    else if (v && typeof v === 'object' && typeof v.seconds === 'number') d = new Date(v.seconds * 1000);
    else if (typeof v === 'number') d = new Date(v);
    else if (typeof v === 'string' && v.trim()) { const s = v.trim(); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s.slice(0, 16); }
    return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
  } catch { return ''; }
}

const first = (r, keys) => { for (const k of keys) { const v = r && r[k]; if (typeof v === 'string' && v.trim()) return v.trim(); } return ''; };
const pad = (s, n) => String(s).padEnd(n);
const dots = (label, n) => `${label} ${'.'.repeat(Math.max(2, 34 - label.length))} ${n}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * The report.
 * @param io { log, projectId, getPointer(uid), listOrganizations(), listCollections(), count(collection, filter), listUsers(orgId), listOldRecords(orgId) }
 *           count filters: { all: true } | { orgId } | { notIn: [orgIds] }; it returns a number, or { error } when the database refuses.
 *           Every one of these only reads.
 */
export async function runFootprint({ args, uid, email, io }) {
  const log = m => io.log(m);
  const stop = msg => { log(`\nStopped: ${msg}`); return { exitCode: 1 }; };

  const pointer = await io.getPointer(uid);
  if (!pointer || !pointer.role) return stop('your login has no user record. Sign in with the platform administrator account of the app.');
  if (pointer.role !== 'ADMIN') return stop(`your role (${pointer.role}) only sees its own organisation. This report needs the platform ADMIN login.`);

  const keep = new Set([pointer.org_id, ...args.keep].filter(Boolean));
  log(`Signed in as ${email} (ADMIN). Project ${io.projectId}. READ-ONLY: nothing is written.`);
  const orgs = (await io.listOrganizations()).slice()
    .sort((a, b) => dateText(a.created_at).localeCompare(dateText(b.created_at)) || String(a.id).localeCompare(String(b.id)));
  const ids = orgs.map(o => o.id);
  if (!orgs.length) { log('\nNo organisations found.'); return { exitCode: 0, summary: [], orphans: [], unscoped: [], refused: [] }; }
  for (const k of args.keep) if (!ids.includes(k)) log(`Note: --keep ${k} is not an organisation that exists.`);
  if (pointer.org_id && !ids.includes(pointer.org_id)) log(`Note: your own organisation (${pointer.org_id}) is not among the organisations.`);

  const collections = (await io.listCollections()).filter(c => !SKIPPED.includes(c));
  const checkLeftover = ids.length <= NOT_IN_LIMIT;
  log(`Counting documents in ${collections.length} collections for ${plural(orgs.length, 'organisation', 'organisations')}...`);
  const rows = await mapLimit(collections, CONCURRENCY, async c => {
    const total = await io.count(c, { all: true });
    if (typeof total !== 'number') return { c, refused: (total && total.error) || 'refused' };
    const per = {};
    for (const id of ids) {
      const n = await io.count(c, { orgId: id });
      if (typeof n !== 'number') return { c, refused: (n && n.error) || 'refused' };
      per[id] = n;
    }
    let leftover = null;
    if (checkLeftover) {
      const n = await io.count(c, { notIn: ids });
      if (typeof n !== 'number') return { c, refused: (n && n.error) || 'refused' };
      leftover = n;
    }
    return { c, total, per, leftover };
  });
  const scanned = rows.filter(r => !r.refused);
  const refused = rows.filter(r => r.refused);

  const summary = orgs.map(o => {
    const items = scanned.filter(r => r.per[o.id] > 0).map(r => ({ c: r.c, n: r.per[o.id] }));
    const docs = items.reduce((s, x) => s + x.n, 0);
    const kept = keep.has(o.id);
    let verdict;
    if (kept) verdict = o.id === pointer.org_id ? 'KEEP (your own organisation)' : 'KEEP (--keep)';
    else if (docs > 0) verdict = `HAS DATA: ${plural(docs, 'document', 'documents')} in ${plural(items.length, 'collection', 'collections')}`;
    else if (refused.length) verdict = `NO DATA FOUND, but ${plural(refused.length, 'collection', 'collections')} could not be counted (see below)`;
    else verdict = 'EMPTY SHELL: only the organisation document';
    return { ...o, kept, docs, items, verdict };
  });

  log(`\nOrganisations (${orgs.length})`);
  for (const s of summary) log(`  ${pad(s.id, 18)} ${pad(s.name || '(no name)', 26)} ${pad(s.status || '', 9)} ${pad(dateText(s.created_at), 11)} ${s.verdict}`);

  for (const s of summary.filter(x => !x.kept && x.docs > 0)) {
    log(`\n${s.id}  ${s.name || ''}  (${plural(s.docs, 'document', 'documents')})`);
    for (const x of s.items) log(`  ${dots(x.c, x.n)}`);
    if (s.items.some(x => x.c === 'users')) {
      log('  People (remove the users record, then users_by_uid/AUTH_UID, then the sign-in account):');
      for (const p of await io.listUsers(s.id)) {
        log(`    ${p.id}  ${p.email || '(no email)'}  ${p.role || ''}  ${p.status || ''}  auth_uid ${p.auth_uid || '(none: never signed in)'}`);
      }
    }
  }

  let orphans = null;
  let unscoped = null;
  log('');
  if (checkLeftover) {
    orphans = scanned.filter(r => r.leftover > 0).map(r => ({ c: r.c, n: r.leftover }));
    unscoped = scanned.map(r => ({ c: r.c, n: r.total - ids.reduce((s, id) => s + r.per[id], 0) - r.leftover })).filter(x => x.n > 0);
    log(`Documents whose org_id is not an existing organisation (left behind by one that was removed): ${orphans.length ? orphans.map(x => `${x.c} ${x.n}`).join(', ') : 'none'}`);
    log(`Documents with no org_id at all (belong to no organisation; look before deleting): ${unscoped.length ? unscoped.map(x => `${x.c} ${x.n}`).join(', ') : 'none'}`);
  } else {
    log(`Documents that belong to no organisation: not checked (more than ${NOT_IN_LIMIT} organisations; the database allows ${NOT_IN_LIMIT} at most).`);
  }
  if (refused.length) log(`Not counted (the database refused the query): ${refused.map(r => `${r.c} (${r.refused})`).join(', ')}`);
  log('Pointers (users_by_uid) are not scanned: the app cannot read other people\'s pointers.');

  for (const s of summary.filter(x => x.kept)) {
    const old = await io.listOldRecords(s.id);
    const n = old.inspections.length + old.audits.length + old.runs.length;
    log(`\nIn ${s.id} (kept): old records of the previous inspection screens, which the numbered screens do not show`);
    if (!n) log('  none');
    for (const [label, list, kind] of [['old inspections', old.inspections, 'inspection'], ['old audits', old.audits, 'audit'], ['old checklist runs', old.runs, 'run']]) {
      if (!list.length) continue;
      log(`  ${label}: ${list.length}`);
      for (const r of list.slice(0, LIST_MAX)) {
        const title = kind === 'run' ? first(r, ['title', 'template_id']) : first(r, ['title', 'name']);
        log(`    ${pad(r.id, 24)} ${pad(title.slice(0, 40), 40)} ${pad(first(r, ['status']), 12)} ${dateText(r.executed_at ?? r.date ?? r.created_at ?? r.completed_at)}`);
      }
      if (list.length > LIST_MAX) log(`    ... and ${list.length - LIST_MAX} more`);
    }
    log(`  numbered inspections (the new system; never remove these): ${old.numbered}`);
  }

  log('\nNothing was written. To remove a test organisation by hand, follow docs/REMOVE_TEST_DATA.md, then run this report again.');
  return { exitCode: 0, summary, orphans, unscoped, refused: refused.map(r => r.c) };
}
