// Read-only backup: copies the database into JSON files, in a folder OUTSIDE the project. Run it BEFORE deleting anything by
// hand in the Firebase console, and regularly while there is no other backup. Nothing in the database is written, ever.
//
//   node scripts/backup.mjs --email YOUR_ADMIN_EMAIL
//   (type your real login email in place of YOUR_ADMIN_EMAIL: no < > brackets, Windows treats them as redirection)
//
// Options
//   --email ADDRESS   the platform ADMIN's login. The password is asked for, hidden.
//   --out FOLDER      where the backup folders go. Default: evirosafe-backups in your user folder. Never inside the project.
//
// It is good only if it ends with "Backup complete" (manifest.json: "complete": true). No manifest.json: the run did not finish.
// It is a copy to read from, not a one-click restore. Photos are links, not files.
// THE FILES HOLD PERSONAL AND INJURY DATA: keep them off shared drives and out of any zip you upload anywhere.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { collectionsInRules, describeSignInError, isInside, parseArgs, runBackup } from './backup-lib.mjs';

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

/** Ends the program without process.exit() while the terminal handle is closing, which crashes Node on Windows. */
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
    for (const l of readFileSync(fileURLToPath(import.meta.url), 'utf8').split(/\r?\n/)) { if (l.startsWith('//')) help.push(l.replace(/^\/\/ ?/, '')); else break; }
    console.log(help.join('\n').trim());
    return finish(args.errors.length ? 2 : 0);
  }
  if (!args.email) { console.error('Error: --email is required (the platform administrator login).'); return finish(2); }
  const base = resolve(args.out || join(homedir(), 'evirosafe-backups'));
  if (isInside(root, base)) {
    console.error(`Error: ${base} is inside the project. A backup there could be committed to the public repository or end up in a zip. Choose a folder outside it.`);
    return finish(2);
  }

  const { initializeApp, deleteApp } = await import('firebase/app');
  const { getAuth, signInWithEmailAndPassword } = await import('firebase/auth');
  const fs = await import('firebase/firestore');
  const config = readFirebaseConfig();
  const app = initializeApp(config, 'backup');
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

  // Every database call here only reads, and only from the server.
  let folder = '';
  const io = {
    log: m => console.log(m),
    projectId: config.projectId,
    now: () => new Date(),
    getPointer: async uid => {
      const s = await fs.getDocFromServer(fs.doc(db, 'users_by_uid', uid));
      return s.exists() ? { role: s.data().role } : null;
    },
    listCollections: async () => collectionsInRules(readFileSync(resolve(root, 'firestore.rules'), 'utf8')),
    list: async name => (await fs.getDocsFromServer(fs.collection(db, name))).docs.map(d => ({ id: d.id, data: d.data() })),
    get: async (name, id) => {
      const s = await fs.getDocFromServer(fs.doc(db, name, id));
      return s.exists() ? { id: s.id, data: s.data() } : null;
    },
    createFolder: async name => {
      mkdirSync(base, { recursive: true });
      folder = join(base, name);
      mkdirSync(folder); // fails if it is there already: a backup is never written over
      return folder;
    },
    write: async (file, text) => writeFileSync(join(folder, file), text, { flag: 'wx' }),
  };

  const result = await runBackup({ uid: cred.user.uid, email: args.email, io });
  await closeApp();
  finish(result.exitCode);
}

main().catch(e => {
  console.error(e);
  console.error('\nThe backup did not finish. Do not delete anything on the strength of it.');
  finish(1);
});
