// The move of old inspections, audits and checklist runs into numbered records, with every outside effect (sign-in,
// reading, writing, asking) behind `io`, so the tests can drive it against an in-memory database. The command-line
// wrapper is scripts/upgrade-inspections.mjs. Nothing here runs on import.
//
// The records are COPIED (see src/lib/inspections/migrate.ts); the old ones are never written.

import { describeSignInError, looksLikeEmail, utcYear } from './upgrade-incidents-lib.mjs';
export { describeSignInError, looksLikeEmail, utcYear };

export function parseArgs(argv) {
  const a = { apply: false, yes: false, email: '', org: '', limit: Infinity, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) { a.errors.push(`${k} needs a value`); return ''; } return v; };
    if (k === '--apply') a.apply = true;
    else if (k === '--yes') a.yes = true;
    else if (k === '--help' || k === '-h') a.help = true;
    else if (k === '--email') a.email = val();
    else if (k === '--org') a.org = val();
    else if (k === '--limit') { const v = val(); if (v !== '') { const n = Number(v); if (!Number.isInteger(n) || n < 1) a.errors.push('--limit needs a whole number of 1 or more'); else a.limit = n; } }
    else a.errors.push(`unknown option ${k}`);
  }
  if (a.email && !looksLikeEmail(a.email)) {
    a.errors.push(`"${a.email}" is not an email address. Type the email you sign in to EviroSafe with, for example name@company.com (not the words in the instructions).`);
  }
  return a;
}

const pad = n => String(n).padStart(4, '0');
const PREFIX = { inspection: 'INS', audit: 'AUD', quick: 'CHK' };
const KIND_ORDER = ['inspection', 'audit', 'quick'];

/**
 * Copies ONE old record inside a transaction. `tx` is { get(path) -> data | null, set(path, data), update(path, data) }.
 * The old record is read again first (it may have been deleted since the plan was made); the counter of the new
 * record's kind is read and bumped in the same transaction, so a number is never skipped or reused. The old record is
 * not written.
 * @param lib { buildMigrated, counterDocId }
 * @param c   a candidate from planMigration
 * @param x   { orgId, importer, year, now }
 * @returns { result: 'created' | 'gone', number? }
 */
export async function migrateTransaction(tx, lib, c, x) {
  const legacy = await tx.get(`${c.source}/${c.legacyId}`);
  if (!legacy) return { result: 'gone' };
  const counterPath = `counters/${lib.counterDocId(c.kind, x.orgId, x.year)}`;
  const counter = await tx.get(counterPath);
  const n = (counter ? Number(counter.value) : 0) + 1;
  const built = lib.buildMigrated(c, { orgId: x.orgId, importer: x.importer, year: x.year, n, now: x.now });
  if (counter) tx.update(counterPath, { value: n }); else tx.set(counterPath, built.counter);
  tx.set(`inspections/${c.targetId}`, built.inspection);
  return { result: 'created', number: built.inspection.number };
}

/**
 * The whole flow.
 * @param io  { log, getPointer(uid), readLegacy(orgId), getCounter(orgId, kind, year), migrateOne(candidate, ctx), confirm(text) }
 * @param lib { planMigration, buildMigrated, counterDocId, MOVE_ROLES }
 * @param clock returns the time in milliseconds; asked again for every record, so a run that crosses midnight UTC on
 *              31 December numbers the later records in the new year (the rules require the current UTC year)
 */
export async function runMigration({ args, uid, email, io, lib, clock = () => Date.now() }) {
  const { planMigration, MOVE_ROLES } = lib;
  const empty = { created: 0, gone: 0, failed: [], numbers: [] };
  const fail = msg => { io.log(`\nStopped: ${msg}`); return { exitCode: 1, ...empty }; };

  const pointer = await io.getPointer(uid);
  if (!pointer || !pointer.docId || !pointer.role) return fail('your login has no user record. Sign in with an administrator account of the app.');
  if (!MOVE_ROLES.includes(pointer.role)) return fail(`your role (${pointer.role}) cannot run the move. It needs ADMIN or ORG_ADMIN.`);
  const orgId = args.org || pointer.org_id;
  if (!orgId) return fail('no organisation. Pass --org ORG_ID.');
  if (pointer.role !== 'ADMIN' && orgId !== pointer.org_id) return fail(`you can only move your own organisation (${pointer.org_id}).`);

  io.log(`Signed in as ${email || pointer.docId} (${pointer.role}); organisation ${orgId}.`);
  io.log(args.apply ? 'MODE: APPLY (numbered copies will be made; the old records are not touched).' : 'MODE: DRY RUN (nothing will be written).');
  io.log('Reading the old records...');
  const legacy = await io.readLegacy(orgId);
  io.log(`  old inspections: ${legacy.inspections.length}, old audits: ${legacy.audits.length}, old checklist runs: ${legacy.runs.length}`);

  const importer = { id: pointer.docId, name: pointer.name || email || pointer.docId, role: pointer.role };
  const plan = planMigration({ ...legacy, now: clock() });
  const todo = plan.toCreate.slice(0, args.limit);
  const year = utcYear(clock());
  const start = {};
  for (const k of KIND_ORDER) start[k] = await io.getCounter(orgId, k, year);
  const noProject = todo.filter(c => !c.draft.project_id).length;

  io.log('\nMove plan');
  io.log(`  Old inspections to copy ............ ${todo.filter(c => c.source === 'inspections').length}`);
  io.log(`  Old audits to copy ................. ${todo.filter(c => c.source === 'audits').length}`);
  io.log(`  Old checklist runs to copy ......... ${todo.filter(c => c.source === 'checklist_runs').length}`);
  io.log(`  Already copied (skipped) ........... ${plan.alreadyCopied}`);
  io.log(`  Cannot be copied (skipped) ......... ${plan.skipped.length}${plan.skipped.length ? '  e.g. ' + plan.skipped.slice(0, 3).map(s => `${s.ref} (${s.reason})`).join('; ') : ''}`);
  io.log(`  Without a project .................. ${noProject}${noProject ? '  (audits never had one; others only administrators will see)' : ''}`);
  for (const k of KIND_ORDER) {
    const n = todo.filter(c => c.kind === k).length;
    if (n) io.log(`  New numbers, ${k.padEnd(10)} ......... ${PREFIX[k]}-${year}-${pad(start[k] + 1)} to ${PREFIX[k]}-${year}-${pad(start[k] + n)}, oldest first`);
  }
  if (args.limit !== Infinity && plan.toCreate.length > todo.length) io.log(`  (--limit ${args.limit}: only the first ${todo.length} of ${plan.toCreate.length})`);
  const moves = Object.entries(plan.moves);
  if (moves.length) { io.log('\nHow the statuses move:'); for (const [k, n] of moves.sort()) io.log(`  ${k}: ${n}`); }
  if (plan.warnings.length) {
    io.log(`\nThings to know (${plan.warnings.length}):`);
    for (const w of plan.warnings.slice(0, 25)) io.log(`  - ${w.ref}: ${w.warning}`);
    if (plan.warnings.length > 25) io.log(`  ... and ${plan.warnings.length - 25} more`);
  }

  if (!args.apply) {
    io.log(todo.length ? '\nNothing was written. To make these copies, run the same command again with --apply.' : '\nNothing to copy.');
    return { exitCode: 0, ...empty, planned: todo.length };
  }
  if (!todo.length) { io.log('\nNothing to copy.'); return { exitCode: 0, ...empty, planned: 0 }; }
  if (!args.yes && !(await io.confirm(`\nThis makes ${todo.length} numbered copy(ies). The old records are not changed. Type MOVE to continue: `))) {
    io.log('Cancelled. Nothing was written.');
    return { exitCode: 0, ...empty, planned: todo.length };
  }

  let created = 0, gone = 0, consecutive = 0;
  const failed = [];
  const numbers = [];
  for (const [i, c] of todo.entries()) {
    try {
      const now = clock();
      const r = await io.migrateOne(c, { orgId, importer, year: utcYear(now), now });
      if (r.result === 'created') { created++; numbers.push(r.number); } else { gone++; io.log(`  SKIPPED ${c.ref}: it is no longer there`); }
      consecutive = 0;
    } catch (e) {
      consecutive++;
      failed.push({ ref: c.ref, code: e?.code, message: e?.message });
      io.log(`  FAILED ${c.ref}: ${e?.code || ''} ${e?.message || e}`);
      if (consecutive >= 3) { io.log('Three failures in a row: stopping. Fix the cause and run again; what was copied is kept.'); break; }
    }
    if ((i + 1) % 10 === 0 || i === todo.length - 1) io.log(`  ${i + 1} of ${todo.length} processed (${created} copied, ${gone} gone, ${failed.length} failed)`);
  }
  io.log(`\nDone. Copied ${created}, no longer there ${gone}, failed ${failed.length}.`);
  if (numbers.length) io.log(`Numbers issued: ${numbers[0]}${numbers.length > 1 ? ` to ${numbers[numbers.length - 1]}` : ''}.`);
  io.log('The old records were not changed.');
  if (failed.length && created === 0 && failed[0].code === 'permission-denied') {
    io.log('The database refused the very first write. Usual causes: the counters for inspections, audits and checklists are not in the deployed rules yet (deploy the rules step that adds them, then run this again), or your role cannot write these records.');
  }
  if (failed.length) io.log('Run the command again to retry the failed ones: it skips everything already copied.');
  return { exitCode: failed.length ? 1 : 0, created, gone, failed, numbers, planned: todo.length };
}
