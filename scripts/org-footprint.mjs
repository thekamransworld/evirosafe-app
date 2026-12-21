// Read-only report of what hangs off each organisation: run it BEFORE removing test organisations by hand in the Firebase console.
// Nothing is written, ever: this script has no write call (docs/REMOVE_TEST_DATA.md explains the removal).
//
//   node scripts/org-footprint.mjs --email YOUR_ADMIN_EMAIL
//   (type your real login email in place of YOUR_ADMIN_EMAIL: no < > brackets, Windows treats them as redirection)
//
// Options
//   --email ADDRESS     the platform ADMIN's login. The password is asked for, hidden.
//   --keep ORG_ID       an organisation to mark KEEP besides your own (repeat the option for several)
//
// For every organisation: how many documents it has in each collection, whether it is an empty shell, who its people are (with
// their sign-in ids, so their accounts can be removed too), documents that belong to no existing organisation, and the old
// inspection, audit and checklist records inside the organisations you keep.
//
// Uses the same Firebase project the app uses (read from src/firebase.ts, or VITE_FIREBASE_* variables).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { collectionsInRules, describeSignInError, parseArgs, runFootprint } from './org-footprint-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
    for (const l of readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')) { if (l.startsWith('//')) help.push(l.replace(/^\/\/ ?/, '')); else break; }
    console.log(help.join('\n').trim());
    return finish(args.errors.length ? 2 : 0);
  }
  if (!args.email) { console.error('Error: --email is required (the platform administrator login).'); return finish(2); }

  const { initializeApp, deleteApp } = await import('firebase/app');
  const { getAuth, signInWithEmailAndPassword } = await import('firebase/auth');
  const fs = await import('firebase/firestore');
  const config = readFirebaseConfig();
  const app = initializeApp(config, 'org-footprint');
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

  // Firestore behind the small interface the tested flow uses. Every call here only reads.
  const rowsOf = async q => (await fs.getDocs(q)).docs.map(d => ({ ...d.data(), id: d.id }));
  const io = {
    log: m => console.log(m),
    projectId: config.projectId,
    getPointer: async uid => {
      const s = await fs.getDoc(fs.doc(db, 'users_by_uid', uid));
      return s.exists() ? { docId: s.data().docId, org_id: s.data().org_id, role: s.data().role } : null;
    },
    listOrganizations: async () => (await rowsOf(fs.collection(db, 'organizations'))).map(o => ({ id: o.id, name: o.name || '', status: o.status || '', created_at: o.created_at })),
    listCollections: async () => collectionsInRules(readFileSync(resolve(root, 'firestore.rules'), 'utf8')),
    count: async (name, f) => {
      try {
        const c = fs.collection(db, name);
        const q = f.all ? c : f.orgId ? fs.query(c, fs.where('org_id', '==', f.orgId)) : fs.query(c, fs.where('org_id', 'not-in', f.notIn));
        return (await fs.getCountFromServer(q)).data().count;
      } catch (e) { return { error: (e && e.code) || String((e && e.message) || e) }; }
    },
    listUsers: async orgId => (await rowsOf(fs.query(fs.collection(db, 'users'), fs.where('org_id', '==', orgId))))
      .map(u => ({ id: u.id, email: u.email || '', role: u.role || '', status: u.status || '', auth_uid: u.auth_uid || '' })),
    listOldRecords: async orgId => {
      const all = name => rowsOf(fs.query(fs.collection(db, name), fs.where('org_id', '==', orgId)));
      const [records, audits, runs] = await Promise.all([all('inspections'), all('audits'), all('checklist_runs')]);
      return { inspections: records.filter(d => !d.number), audits, runs, numbered: records.filter(d => d.number).length };
    },
  };

  const result = await runFootprint({ args, uid: cred.user.uid, email: args.email, io });
  await closeApp();
  finish(result.exitCode);
}

main().catch(e => { console.error(e); finish(1); });
