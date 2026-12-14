// npm run dev:rules: builds the go-live rules and deploys them to the TEST project in devtest/.env.local.
//   --build-only   write devtest/firestore.rules and stop
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { devProject, devRules } from './devtest-lib.mjs';
import { buildInspectionsRules } from './inspections-rules-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildOnly = process.argv.includes('--build-only');
try {
  const project = buildOnly ? null : devProject(root);
  const model = resolve(root, 'node_modules/.cache/rules-gen/inspections-dev.mjs');
  mkdirSync(dirname(model), { recursive: true });
  buildSync({ entryPoints: [resolve(root, 'src/lib/inspections/model.ts')], outfile: model, bundle: true, platform: 'node', format: 'esm', logLevel: 'error' });
  const { text } = buildInspectionsRules(await import(`${pathToFileURL(model).href}?t=${Date.now()}`));
  const dir = resolve(root, 'devtest');
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, '.gitignore'), '*\n');
  writeFileSync(resolve(dir, 'firestore.rules'), devRules(readFileSync(resolve(root, 'firestore.rules'), 'utf8'), text));
  writeFileSync(resolve(dir, 'firebase.json'), `${JSON.stringify({ firestore: { rules: 'firestore.rules' } }, null, 2)}\n`);
  if (buildOnly) { console.log('Wrote devtest/firestore.rules'); process.exit(0); }
  console.log(`Deploying the test rules to ${project} ...`);
  // The project ID was checked above (letters, digits, hyphens), so it is safe on a command line.
  const r = spawnSync(`firebase deploy --only firestore:rules --project ${project} --config devtest/firebase.json`, { cwd: root, stdio: 'inherit', shell: true });
  process.exit(r.status ?? 1);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
