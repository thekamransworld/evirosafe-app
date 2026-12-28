// Bundles the tests with esbuild (so the TypeScript sources run as-is in Node) and runs them with the
// built-in test runner.
//   npm run test:ptw        the permit-to-work suite
//   npm run test:actions    the actions suite and the shared rules (counters, notifications)
//   npm run test:incidents  the incident-report suite
//   npm run test:kpi        the KPI calculations and the screens that show them
//   npm run test:all        everything
//   node scripts/run-tests.mjs lock         only the role lock on the legacy collections
//   node scripts/run-tests.mjs inspections  only the inspections decision layer
//   node scripts/run-tests.mjs identity     only the identity lock (the pointer, the users, the organisations)
//   node scripts/run-tests.mjs backup       only the read-only database backup
//   node scripts/run-tests.mjs modals       only the modal layer (the shared portal, and the check that every overlay uses it)
//
//   PTW      tests/ptw.lib.test.ts          the permit engine, gates, validity, gas, SIMOPS
//            tests/ptw.rules.sim.test.ts    the generated Firestore rules, run against the engine
//            tests/ptw.rules.gen.test.ts    the rules generator and firestore.rules splicing
//            tests/ptw.service.test.ts      ptwService.ts end to end, with writes judged by the generated rules
//            tests/ptw.ui.test.tsx          the permit screens rendered with fixtures (no browser)
//            tests/ptw.public.test.tsx      the QR status page, the permit PDF, and course tagging
//   ACTIONS  tests/actions.*.test.ts(x)     engine, rules (against the engine and forged writes), service,
//                                           screens, and the one-off import
//   SHARED   tests/shared.*.test.ts         counters and notifications rules, the notification service
//   LOCK     tests/lock.rules.sim.test.ts   the role lock on the 37 old collections (inspections, audits, checklists, man-hours, the
//                                           activity log and 31 registers), run against the real text of firestore.rules
//   INSPECTIONS tests/inspections.*.test.ts  the decision layer of inspections, audits and quick checks
//   MODALS   tests/modals.*.test.ts(x)     ModalPortal (string render and a simulated page) and a source check that every overlay uses it
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(root, 'node_modules/.cache/evirosafe-tests');
mkdirSync(outdir, { recursive: true });
const SUITES = {
  ptw: ['ptw.lib.test', 'ptw.rules.sim.test', 'ptw.rules.gen.test', 'ptw.service.test', 'ptw.ui.test', 'ptw.public.test'],
  actions: [
    'actions.lib.test', 'actions.rules.sim.test', 'actions.rules.gen.test', 'actions.service.test',
    'actions.ui.test', 'actions.migrate.test', 'shared.rules.test', 'shared.notifications.test',
  ],
};
SUITES.deps = ['dependencies.test', 'deadfiles.test', 'invented.test', 'localdate.test'];
SUITES.incidents = [
  'incidents.lib.test', 'incidents.rules.sim.test', 'incidents.service.test', 'incidents.ui.test', 'incidents.migrate.test', 'incidents.pdf.test',
];
SUITES.kpi = ['kpi.lib.test', 'kpi.ui.test'];
SUITES.lock = ['lock.rules.sim.test', 'rules.isolation.test', 'readaudience.test'];
SUITES.inspections = ['inspections.lib.test', 'inspections.writes.test', 'inspections.rules.sim.test', 'inspections.service.test', 'inspections.controller.test', 'inspections.migrate.test', 'inspections.ui.lib.test', 'inspections.ui.test', 'inspections.conduct.dom.test', 'inspections.devtest.test', 'inspections.compat.test', 'inspections.golive.test'];
SUITES.identity = ['identity.rules.sim.test', 'identity.claim.test', 'identity.ui.test', 'identity.orgs.test', 'orgfootprint.test'];
SUITES.backup = ['backup.test'];
SUITES.modals = ['modals.portal.test', 'modals.portal.dom.test', 'modals.layout.test'];
SUITES.all = [...SUITES.ptw, ...SUITES.actions, ...SUITES.incidents, ...SUITES.kpi, ...SUITES.lock, ...SUITES.inspections, ...SUITES.identity, ...SUITES.modals, ...SUITES.deps, ...SUITES.backup];
const suite = process.argv[2] ?? 'all';
if (!SUITES[suite]) { console.error(`Unknown suite "${suite}". Use one of: ${Object.keys(SUITES).join(', ')}`); process.exit(2); }
const names = SUITES[suite];

// The service and UI tests run the real source against in-memory stand-ins for Firebase and the app contexts.
// Windows paths use backslashes; compare importers with forward slashes so the stand-ins apply there too.
const fwd = p => String(p).replace(/\\/g, '/');
const fakeFirebase = {
  name: 'fake-firebase',
  setup(b) {
    b.onResolve({ filter: /^firebase\/firestore$/ }, () => ({ path: resolve(root, 'tests/helpers/fakeFirestore.ts') }));
    b.onResolve({ filter: /^firebase\/auth$/ }, () => ({ path: resolve(root, 'tests/helpers/fakeAuth.ts') }));
    b.onResolve({ filter: /\/firebase$/ }, a => (fwd(a.importer).includes('/src/') ? { path: resolve(root, 'tests/helpers/fakeFirebase.ts') } : undefined));
    b.onResolve({ filter: /\/contexts$/ }, a => (fwd(a.importer).includes('/src/components/') ? { path: resolve(root, 'tests/helpers/fakeContexts.tsx') } : undefined));
  },
};

// A test file that is not there (a partly extracted zip, say) is reported, not fatal.
const found = names
  .map(n => ({ n, file: [resolve(root, `tests/${n}.ts`), resolve(root, `tests/${n}.tsx`)].find(f => existsSync(f)) }));
const missing = found.filter(x => !x.file).map(x => x.n);
if (missing.length) console.warn(`\nWARNING: test file(s) not found, skipped: ${missing.map(n => `tests/${n}`).join(', ')}.\n         Extract the latest zip over the project again to get them.\n`);
const present = found.filter(x => x.file);

await build({
  entryPoints: present.map(x => x.file),
  outdir,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  define: { 'import.meta.env': '{}' },
  external: ['jsdom'],
  jsx: 'automatic',
  // react-dom/server is CommonJS and requires Node built-ins; give the ES-module bundle a `require`.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  loader: { '.css': 'empty', '.svg': 'empty', '.png': 'empty' },
  plugins: [fakeFirebase],
});

const r = spawnSync(process.execPath, ['--test', ...present.map(x => resolve(outdir, `${x.n}.mjs`))], { stdio: 'inherit', cwd: root });
process.exit(r.status ?? 1);
