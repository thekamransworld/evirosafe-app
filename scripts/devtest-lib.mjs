// `npm run dev:test` and `npm run dev:rules` work against a TEST Firebase project whose web keys are in devtest/.env.local.
// Both stop unless that file is complete and names another project than the real one, so neither can reach real data.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { START_MARK as INSPECTIONS_START } from './inspections-rules-lib.mjs';

export const PRODUCTION = 'evirosafe-auth';
export const NEEDED = ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET', 'VITE_FIREBASE_MESSAGING_SENDER_ID', 'VITE_FIREBASE_APP_ID'];

/** The test project's ID, or an error that says what to fix. */
export function checkDevEnv(text) {
  const env = {};
  for (const line of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*["']?([^"'#\s]*)["']?\s*$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  const missing = NEEDED.filter(k => !env[k]);
  if (missing.length) throw new Error(`devtest/.env.local needs a value for: ${missing.join(', ')}.`);
  const real = v => v === PRODUCTION || v.startsWith(`${PRODUCTION}.`);
  if ([env.VITE_FIREBASE_PROJECT_ID, env.VITE_FIREBASE_AUTH_DOMAIN, env.VITE_FIREBASE_STORAGE_BUCKET].some(real)) {
    throw new Error('devtest/.env.local names the REAL project. Use the keys of your test project.');
  }
  if (!/^[a-z0-9-]{4,40}$/.test(env.VITE_FIREBASE_PROJECT_ID)) throw new Error('VITE_FIREBASE_PROJECT_ID in devtest/.env.local is not a project ID.');
  return env.VITE_FIREBASE_PROJECT_ID;
}

export function devProject(root) {
  let text;
  try { text = readFileSync(resolve(root, 'devtest/.env.local'), 'utf8'); } catch { throw new Error('There is no devtest/.env.local yet. See docs/DEV_TEST.md.'); }
  return checkDevEnv(text);
}

/** The test project's firebase.json: the same Firestore files as the real one, so queries that need an index have it. */
export const DEV_FIREBASE = { firestore: { rules: 'firestore.rules', indexes: 'firestore.indexes.json' } };

const INTERIM = '    match /inspections/{docId} {';
/** firestore.rules with the go-live inspections section in place of the interim lock. */
export function devRules(rulesText, section) {
  const t = rulesText.replace(/\r\n/g, '\n');
  if (t.includes(INSPECTIONS_START)) return t; // after go-live the file already carries the generated section
  const at = t.indexOf(INTERIM);
  const end = t.indexOf('\n    }\n', at);
  if (at < 0 || end < 0 || t.indexOf(INTERIM, at + 1) >= 0) throw new Error('firestore.rules should have exactly one interim block for inspections.');
  return `${t.slice(0, at)}${section}\n${t.slice(end + '\n    }\n'.length)}`;
}
