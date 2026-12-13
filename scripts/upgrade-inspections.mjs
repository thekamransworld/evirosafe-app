// One-off MOVE of the old inspections, audits and checklist runs into numbered records (the `inspections` collection).
// The old records are COPIED, never changed: until the copies are checked they stay where they are.
//
//   node scripts/upgrade-inspections.mjs --email YOUR_ADMIN_EMAIL                DRY RUN: reads, reports, writes nothing
//   node scripts/upgrade-inspections.mjs --email YOUR_ADMIN_EMAIL --apply        writes (asks you to type MOVE first)
//   (type your real login email in place of YOUR_ADMIN_EMAIL: no < > brackets, Windows treats them as redirection)
//
// Options
//   --email ADDRESS            the administrator's login (ADMIN or ORG_ADMIN). The password is asked for, hidden.
//   --org ID                   organisation to move (the platform ADMIN may name one; others use their own)
//   --limit N                  copy only the first N (to try it on a few records first)
//   --yes                      do not ask for the MOVE confirmation
//
// What it does: each old record becomes a NEW numbered record (INS-, AUD- or CHK-YYYY-NNNN, oldest first) that keeps
// the old id (legacy_id), the old status (legacy_status) and the dates it had. Each copy is one transaction together
// with its number, so a number is never skipped or reused, a record that is already copied is skipped, and a run that
// stopped half way can simply be run again. What cannot be carried over faithfully is listed in the dry run. Run it
// BEFORE the new inspection rules are deployed (they only let a new record start empty), and after the rules that
// add the three counters are deployed: docs/INSPECTIONS_SYSTEM.md has the order.
//
// Uses the same Firebase project the app uses (read from src/firebase.ts, or VITE_FIREBASE_* variables).

import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import readline from 'node:readline';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

import { describeSignInError, migrateTransaction, parseArgs, runMigration } from './upgrade-inspections-lib.mjs';

// ─── command line ─────────────────────────────────────────────────────────

function ask(question, { hidden = false } = {}) {
  return new Promise(resolveAnswer => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    if (hidden) {
      // After the prompt is on screen, nothing typed is echoed, and nothing is redrawn when you press backspace.
      const write = rl._writeToOutput.bind(rl);
      rl._writeToOutput = s => { if (!muted) write(s); };
    }
    rl.question(question, answer => { muted = false; rl.close(); try { process.stdin.pause(); } catch { /* not a terminal */ } if (hidden) process.stdout.write('\n'); resolveAnswer(answer); });
    muted = hidden;
  });
}

/** The Firebase web config the app itself uses (public identifiers, not secrets): the env vars, or the defaults in src/firebase.ts. */
function readFirebaseConfig() {
  const src = readFileSync(resolve(root, 'src/firebase.ts'), 'utf8');
  const field = (name, env) => process.env[env] || (new RegExp(`${name}:\\s*import\\.meta\\.env\\.\\w+\\s*\\|\\|\\s*"([^"]+)"`).exec(src)?.[1]);
  const cfg = {
    apiKey: field('apiKey', 'VITE_FIREBASE_API_KEY'), authDomain: field('authDomain', 'VITE_FIREBASE_AUTH_DOMAIN'),
    projectId: field('projectId', 'VITE_FIREBASE_PROJECT_ID'), appId: field('appId', 'VITE_FIREBASE_APP_ID'),
  };
  for (const [k, v] of Object.entries(cfg)) if (!v) throw new Error(`Could not find the Firebase ${k}. Set VITE_FIREBASE_* or check src/firebase.ts.`);
  return cfg;
}

/**
 * Ends the program. Calling process.exit() while the terminal handle is still closing crashes Node on Windows
 * ("Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)"), so the exit code is set, the terminal is released,
 * and Node is left to end by itself; the forced exit is only a fallback for connections that keep it alive.
 */
function finish(code) {
  process.exitCode = code;
  try { process.stdin.pause(); } catch { /* not a terminal */ }
  setTimeout(() => process.exit(code), 1500).unref();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.errors.length) {
    if (args.errors.length) console.error(args.errors.map(e => `Error: ${e}`).join('\n') + '\n');
    // The help is the comment block at the top of this file.
    const help = [];
    for (const l of readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')) { if (l.startsWith('//')) help.push(l.replace(/^\/\/ ?/, '')); else if (l.trim() === '' && help.length) help.push(''); else break; }
    console.log(help.join('\n').trim());
    process.exit(args.errors.length ? 2 : 0);
  }
  if (!args.email) { console.error('Error: --email is required (the administrator login).'); process.exit(2); }

  // The pure code (the planner, the document builder) is the same TypeScript the app and its tests use.
  const { buildSync } = await import('esbuild');
  const cache = resolve(root, 'node_modules/.cache/upgrade-inspections');
  mkdirSync(cache, { recursive: true });
  const outfile = resolve(cache, 'lib.mjs');
  buildSync({
    stdin: {
      contents: [
        "export { planMigration, buildMigrated } from './src/lib/inspections/migrate';",
        "export { OVERRIDERS as MOVE_ROLES, counterDocId } from './src/lib/inspections/model';",
        "export { resolveSentinels } from './src/lib/shared/writes';",
      ].join('\n'),
      resolveDir: root, loader: 'ts', sourcefile: 'move-entry.ts',
    },
    outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error',
  });
  const lib = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);

  const { initializeApp, deleteApp } = await import('firebase/app');
  const { getAuth, signInWithEmailAndPassword } = await import('firebase/auth');
  const fs = await import('firebase/firestore');
  const app = initializeApp(readFirebaseConfig(), 'upgrade-inspections');
  const closeApp = async () => { try { await deleteApp(app); } catch { /* already closed */ } };
  const db = fs.getFirestore(app);

  const password = await ask(`Password for ${args.email} (what you type is not shown): `, { hidden: true });
  let cred;
  try { cred = await signInWithEmailAndPassword(getAuth(app), args.email, password); }
  catch (e) {
    console.error(`\nCould not sign in. ${describeSignInError(e.code)}`);
    await closeApp();
    return finish(1);
  }

  // Firestore behind the small interface the tested flow uses: paths like "reports/abc", plain data in and out.
  const refOf = path => fs.doc(db, ...path.split('/'));
  const toFirestore = data => lib.resolveSentinels(data, s => (s.__sentinel === 'serverTimestamp' ? fs.serverTimestamp() : s.__sentinel === 'timestamp' ? fs.Timestamp.fromMillis(s.ms) : fs.deleteField()));
  const adapt = tx => ({
    get: async path => { const s = await tx.get(refOf(path)); return s.exists() ? s.data() : null; },
    set: (path, data) => { tx.set(refOf(path), toFirestore(data)); },
    update: (path, data) => { tx.update(refOf(path), toFirestore(data)); },
  });

  const io = {
    log: m => console.log(m),
    getPointer: async uid => {
      const s = await fs.getDoc(fs.doc(db, 'users_by_uid', uid));
      if (!s.exists()) return null;
      const p = s.data();
      let name = '';
      try { const u = await fs.getDoc(fs.doc(db, 'users', p.docId)); name = u.exists() ? (u.data().name || '') : ''; } catch { /* the name is only for the history */ }
      return { docId: p.docId, org_id: p.org_id, role: p.role, name };
    },
    readLegacy: async orgId => {
      const all = async name => (await fs.getDocs(fs.query(fs.collection(db, name), fs.where('org_id', '==', orgId)))).docs.map(d => ({ ...d.data(), id: d.id }));
      const [records, audits, runs, tpls, users] = await Promise.all([all('inspections'), all('audits'), all('checklist_runs'), all('checklist_templates'), all('users')]);
      const title = t => (typeof t === 'string' ? t : t && typeof t === 'object' ? (t.en || Object.values(t).find(x => typeof x === 'string') || '') : '');
      const templates = {};
      for (const t of tpls) templates[t.id] = { title: title(t.title), items: Array.isArray(t.items) ? t.items : [] };
      return {
        inspections: records.filter(d => !d.number), audits, runs, existingIds: records.map(d => d.id), templates,
        people: users.map(u => ({ id: u.id, name: u.name || '' })),
      };
    },
    getCounter: async (orgId, kind, year) => {
      const s = await fs.getDoc(fs.doc(db, 'counters', lib.counterDocId(kind, orgId, year)));
      return s.exists() ? Number(s.data().value) : 0;
    },
    migrateOne: (c, x) => fs.runTransaction(db, tx => migrateTransaction(adapt(tx), lib, c, x)),
    confirm: async text => (await ask(text)).trim() === 'MOVE',
  };

  const result = await runMigration({ args, uid: cred.user.uid, email: args.email, io, lib });
  await closeApp();
  finish(result.exitCode);
}

main().catch(e => { console.error(e); finish(1); });
