// Deletes the six files nothing imports any more. Each one is checked first: if any file of the project still imports it, it is
// kept and named. Safe to run twice.
//   node scripts/remove-dead-files.mjs          delete them
//   node scripts/remove-dead-files.mjs --check  only say what would happen
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEAD, importersOf } from './remove-dead-files-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checkOnly = process.argv.includes('--check');

const files = [];
const walk = dir => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name)) files.push({ path: relative(root, p).split(sep).join('/'), text: readFileSync(p, 'utf8') });
  }
};
for (const d of ['src', 'tests', 'scripts']) if (existsSync(join(root, d))) walk(join(root, d));

let removed = 0, kept = 0;
for (const f of DEAD) {
  if (!existsSync(resolve(root, f))) { console.log('already gone', f); continue; }
  const users = importersOf(files, f).filter(u => !DEAD.includes(u));
  if (users.length) { console.log(`KEPT ${f}: still imported by ${users.join(', ')}`); kept++; continue; }
  if (checkOnly) { console.log('would remove', f); removed++; continue; }
  rmSync(resolve(root, f));
  console.log('removed', f);
  removed++;
}
console.log(kept ? `${kept} file(s) kept because something imports them: look at the lines above.` : removed ? (checkOnly ? 'Nothing was deleted (--check).' : 'Done. git add src stages the deletions.') : 'Nothing to remove.');
process.exitCode = kept ? 1 : 0;
