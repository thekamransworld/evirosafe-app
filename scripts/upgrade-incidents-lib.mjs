// The upgrade of old incident reports, with every outside effect (sign-in, reading, writing, asking) behind `io`, so
// the tests can drive it against an in-memory database judged by the generated rules. The command-line wrapper is
// scripts/upgrade-incidents.mjs. Nothing here runs on import.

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

/** Something@something.something, nothing odd in it. Not a full validation: it catches a placeholder left in. */
export function looksLikeEmail(s) {
  return /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(String(s || ''));
}

/** A plain sentence for a Firebase sign-in error code. */
export function describeSignInError(code) {
  switch (code) {
    case 'auth/invalid-email': return 'That is not a valid email address.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found': return 'The email or the password is wrong.';
    case 'auth/too-many-requests': return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/user-disabled': return 'This account is disabled.';
    case 'auth/network-request-failed': return 'Could not reach Firebase. Check the internet connection.';
    default: return `Could not sign in (${code || 'unknown error'}).`;
  }
}

const pad = n => String(n).padStart(4, '0');
/** The database rules compare the report's year with the UTC year of the moment it is written. */
export const utcYear = ms => new Date(ms).getUTCFullYear();

/**
 * Upgrades ONE report inside a transaction. `tx` is { get(path) -> data | null, set(path, data), update(path, data) };
 * the command-line wrapper puts Firestore behind it, the tests put the in-memory database behind it.
 * It reads the report again first, because the plan was made from an earlier read: someone may have upgraded or
 * deleted it since. The counter is read and bumped in the same transaction, so a number is never skipped or reused.
 * @param lib { planUpgrade, buildUpgrade, counterDocId }
 * @param c   a candidate from planUpgrade
 * @param x   { orgId, importer, year, now }
 * @returns { result: 'upgraded' | 'exists' | 'gone' | 'skipped', number?, reason? }
 */
export async function upgradeTransaction(tx, lib, c, x) {
  const reportPath = `reports/${c.id}`;
  const current = await tx.get(reportPath);
  if (!current) return { result: 'gone' };
  const check = lib.planUpgrade([{ ...current, id: c.id }]);
  if (check.alreadyUpgraded) return { result: 'exists', number: current.number };
  if (check.toUpgrade.length === 0) return { result: 'skipped', reason: check.skipped[0]?.reason ?? 'it can no longer be upgraded' };

  const counterPath = `counters/${lib.counterDocId('inc', x.orgId, x.year)}`;
  const counter = await tx.get(counterPath);
  const n = (counter ? Number(counter.value) : 0) + 1;
  const built = lib.buildUpgrade({ status: current.status }, { orgId: x.orgId, importer: x.importer, year: x.year, n, now: x.now });
  if (counter) tx.update(counterPath, { value: n }); else tx.set(counterPath, built.counter);
  tx.update(reportPath, built.update);
  return { result: 'upgraded', number: built.update.number };
}

/**
 * The whole flow.
 * @param io  { log, getPointer(uid), readReports(orgId), getCounter(orgId, year), upgradeOne(candidate, ctx), confirm(text) }
 * @param lib { planUpgrade, buildUpgrade, counterDocId, UPGRADE_ROLES }
 * @param clock returns the time in milliseconds; asked again for every report, so a run that crosses midnight UTC
 *              on 31 December numbers the later reports in the new year (the rules require the current UTC year)
 */
export async function runUpgrade({ args, uid, email, io, lib, clock = () => Date.now() }) {
  const { planUpgrade, UPGRADE_ROLES } = lib;
  const empty = { upgraded: 0, exists: 0, gone: 0, skipped: 0, failed: [], numbers: [] };
  const fail = msg => { io.log(`\nStopped: ${msg}`); return { exitCode: 1, ...empty }; };

  const pointer = await io.getPointer(uid);
  if (!pointer || !pointer.docId || !pointer.role) return fail('your login has no user record. Sign in with an administrator account of the app.');
  if (!UPGRADE_ROLES.includes(pointer.role)) return fail(`your role (${pointer.role}) cannot run the upgrade. It needs ADMIN or ORG_ADMIN.`);
  const orgId = args.org || pointer.org_id;
  if (!orgId) return fail('no organisation. Pass --org ORG_ID.');
  if (pointer.role !== 'ADMIN' && orgId !== pointer.org_id) return fail(`you can only upgrade your own organisation (${pointer.org_id}).`);

  io.log(`Signed in as ${email || pointer.docId} (${pointer.role}); organisation ${orgId}.`);
  io.log(args.apply ? 'MODE: APPLY (reports will be upgraded in place).' : 'MODE: DRY RUN (nothing will be written).');
  io.log('Reading the reports...');
  const reports = await io.readReports(orgId);
  io.log(`  reports: ${reports.length}`);

  const importer = { id: pointer.docId, name: pointer.name || email || pointer.docId, role: pointer.role };
  const plan = planUpgrade(reports);
  const todo = plan.toUpgrade.slice(0, args.limit);
  const year = utcYear(clock());
  const counter = await io.getCounter(orgId, year);
  const noProject = todo.filter(c => c.noProject).length;

  io.log('\nUpgrade plan');
  io.log(`  Old reports to upgrade ............. ${plan.toUpgrade.length}`);
  io.log(`  Already upgraded (skipped) ......... ${plan.alreadyUpgraded}`);
  io.log(`  Cannot be upgraded (skipped) ....... ${plan.skipped.length}${plan.skipped.length ? '  e.g. ' + plan.skipped.slice(0, 3).map(s => `${s.ref} (${s.reason})`).join('; ') : ''}`);
  io.log(`  Without a project .................. ${noProject}${noProject ? '  (only administrators will see them)' : ''}`);
  if (todo.length) io.log(`  New numbers ........................ INC-${year}-${pad(counter + 1)} to INC-${year}-${pad(counter + todo.length)}, oldest report first`);
  if (args.limit !== Infinity && plan.toUpgrade.length > todo.length) io.log(`  (--limit ${args.limit}: only the first ${todo.length} of ${plan.toUpgrade.length})`);
  if (plan.warnings.length) {
    io.log(`\nThings to know (${plan.warnings.length}):`);
    for (const w of plan.warnings.slice(0, 25)) io.log(`  - ${w.ref}: ${w.warning}`);
    if (plan.warnings.length > 25) io.log(`  ... and ${plan.warnings.length - 25} more`);
  }

  if (!args.apply) {
    io.log(todo.length ? '\nNothing was written. To upgrade these, run the same command again with --apply.' : '\nNothing to upgrade.');
    return { exitCode: 0, ...empty, planned: todo.length };
  }
  if (!todo.length) { io.log('\nNothing to upgrade.'); return { exitCode: 0, ...empty, planned: 0 }; }
  if (!args.yes && !(await io.confirm(`\nThis upgrades ${todo.length} report(s) in place: each keeps everything it has and gains a number and a history entry. Type UPGRADE to continue: `))) {
    io.log('Cancelled. Nothing was written.');
    return { exitCode: 0, ...empty, planned: todo.length };
  }

  let upgraded = 0, exists = 0, gone = 0, skipped = 0, consecutive = 0;
  const failed = [];
  const numbers = [];
  for (const [i, c] of todo.entries()) {
    try {
      const now = clock();
      const r = await io.upgradeOne(c, { orgId, importer, year: utcYear(now), now });
      if (r.result === 'upgraded') { upgraded++; numbers.push(r.number); }
      else if (r.result === 'exists') exists++;
      else if (r.result === 'gone') gone++;
      else { skipped++; io.log(`  SKIPPED ${c.ref}: ${r.reason}`); }
      consecutive = 0;
    } catch (e) {
      consecutive++;
      failed.push({ ref: c.ref, code: e?.code, message: e?.message });
      io.log(`  FAILED ${c.ref}: ${e?.code || ''} ${e?.message || e}`);
      if (consecutive >= 3) { io.log('Three failures in a row: stopping. Fix the cause and run again; what was upgraded is kept.'); break; }
    }
    if ((i + 1) % 10 === 0 || i === todo.length - 1) io.log(`  ${i + 1} of ${todo.length} processed (${upgraded} upgraded, ${exists + gone + skipped} not needed, ${failed.length} failed)`);
  }
  io.log(`\nDone. Upgraded ${upgraded}, already upgraded ${exists}, no longer there ${gone}, no longer eligible ${skipped}, failed ${failed.length}.`);
  if (numbers.length) io.log(`Numbers issued: ${numbers[0]}${numbers.length > 1 ? ` to ${numbers[numbers.length - 1]}` : ''}.`);
  io.log('Nothing else in the old reports was changed.');
  if (failed.length) io.log('Run the command again to retry the failed ones: it skips everything already upgraded.');
  return { exitCode: failed.length ? 1 : 0, upgraded, exists, gone, skipped, failed, numbers, planned: todo.length };
}
