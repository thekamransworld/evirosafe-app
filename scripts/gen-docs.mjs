// Regenerates the generated documentation from the models and the generated rules:
//   docs/ACTIONS_SYSTEM.md     docs/INCIDENTS_SYSTEM.md     docs/INSPECTIONS_SYSTEM.md     docs/KPI_SYSTEM.md
//   npm run gen:docs      rewrite the files
//   npm run check:docs    fail (exit 1) if any is out of date
import { buildSync } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildActionsDoc } from './actions-docs-lib.mjs';
import { buildIncidentsDoc } from './incidents-docs-lib.mjs';
import { buildInspectionsDoc } from './inspections-docs-lib.mjs';
import { buildKpiDoc } from './kpi-docs-lib.mjs';
import { extractBlock } from './rules-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = resolve(root, 'node_modules/.cache/rules-gen');
mkdirSync(cacheDir, { recursive: true });

const TARGETS = [
  { file: 'docs/ACTIONS_SYSTEM.md', model: 'src/lib/actions/model.ts', cache: 'actions-docs-model.mjs', block: 'ACTIONS', build: buildActionsDoc },
  { file: 'docs/INCIDENTS_SYSTEM.md', model: 'src/lib/incidents/model.ts', cache: 'incidents-docs-model.mjs', block: 'INCIDENTS', build: buildIncidentsDoc },
  { file: 'docs/INSPECTIONS_SYSTEM.md', model: 'src/lib/inspections/model.ts', cache: 'inspections-docs-model.mjs', block: null, build: buildInspectionsDoc },
  { file: 'docs/KPI_SYSTEM.md', model: 'src/lib/kpiCalculations.ts', cache: 'kpi-docs-model.mjs', block: null, build: buildKpiDoc },
];

const rules = readFileSync(resolve(root, 'firestore.rules'), 'utf8');
const check = process.argv.includes('--check');
let stale = 0;

for (const t of TARGETS) {
  const outfile = resolve(cacheDir, t.cache);
  buildSync({ entryPoints: [resolve(root, t.model)], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error' });
  const model = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`);
  const doc = t.build(model, t.block ? (extractBlock(rules, t.block) ?? '') : '') + '\n';
  const target = resolve(root, t.file);

  if (check) {
    let have = '';
    try { have = readFileSync(target, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing */ }
    if (have !== doc) { console.error(`${t.file} is out of date. Run: npm run gen:docs`); stale++; }
    else console.log(`${t.file} is up to date.`);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, doc);
    console.log(`Wrote ${t.file}`);
  }
}
if (stale) process.exit(1);
