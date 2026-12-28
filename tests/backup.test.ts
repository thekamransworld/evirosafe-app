// The read-only backup (scripts/backup-lib.mjs): against an in-memory database and files, against the real database types,
// against what the rules let the platform ADMIN read, and source checks that the command-line wrapper can only read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, posix, win32 } from 'node:path';
import { BY_ID, COUNTER_KINDS, NOT_INCLUDED, collectionsInRules, encodeValue, folderName, isInside, parseArgs, runBackup } from '../scripts/backup-lib.mjs';
import { World } from './helpers/rulesSim';
import { REAL, functionText, parseMatch } from './helpers/identityRules';

const ALL: string[] = collectionsInRules(REAL);
const LISTED = ALL.filter(c => !(c in NOT_INCLUDED) && !BY_ID.includes(c));
const rec = (id: string, data: Record<string, unknown> = {}) => ({ id, data });
const DATA: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = {
  organizations: [rec('org_1'), rec('org_2')],
  reports: [rec('r1'), rec('r2')],
  report_private: [rec('r2', { injury: 'x' })],
  counters: [rec('inc_org_1_2026', { value: 2 }), rec('ptw_org_2_2025', { value: 7 })],
  ptws: [rec('p1'), rec('p2'), rec('p3')],
};
const refused = () => Object.assign(new Error('no'), { code: 'permission-denied' });

function world(o: { role?: string | null; refuse?: string[]; refuseGet?: string[] } = {}) {
  const files: Record<string, string> = {};
  const steps: string[] = [];
  const logs: string[] = [];
  const io = {
    log: (m: string) => { logs.push(m); },
    projectId: 'demo',
    now: () => new Date(2026, 11, 28, 14, 5, 9),
    getPointer: async () => (o.role === null ? null : { role: o.role ?? 'ADMIN' }),
    listCollections: async () => ALL,
    list: async (c: string) => {
      assert.ok(LISTED.includes(c), `${c} must not be listed`);
      if (o.refuse?.includes(c)) throw refused();
      return DATA[c] ?? [];
    },
    get: async (c: string, id: string) => {
      assert.ok(BY_ID.includes(c), `${c} is not read by ID`);
      if (o.refuseGet?.includes(`${c}/${id}`)) throw refused();
      return DATA[c]?.find(d => d.id === id) ?? null;
    },
    createFolder: async (name: string) => { steps.push(`folder ${name}`); return `/out/${name}`; },
    write: async (f: string, text: string) => { steps.push(f); files[f] = text; },
  };
  const json = (f: string) => JSON.parse(files[f]);
  return { io, files, steps, logs, json };
}
const run = async (o: Parameters<typeof world>[0] = {}) => { const w = world(o); return { ...w, result: await runBackup({ uid: 'u', email: 'a@b.co', io: w.io }) }; };

test('backup: every collection of the rules is copied or named as left out, and the manifest is written last', async () => {
  const w = await run();
  assert.equal(w.result.exitCode, 0);
  assert.equal(w.steps[0], 'folder backup-2026-12-28_14-05-09');
  assert.equal(w.steps.at(-1), 'manifest.json');
  const written = w.steps.slice(1, -1).map(f => f.replace(/\.json$/, '')).sort();
  assert.deepEqual([...written, ...Object.keys(NOT_INCLUDED)].sort(), [...ALL].sort());
  assert.deepEqual(w.json('ptws.json').map((d: { id: string }) => d.id), ['p1', 'p2', 'p3']);
  const m = w.json('manifest.json');
  assert.equal(m.complete, true);
  assert.equal(m.project, 'demo');
  assert.deepEqual(m.failed, {});
  assert.equal(m.collections.ptws, 3);
  assert.equal(m.documents, 10);
  assert.match(w.logs.join('\n'), /Backup complete: 10 documents/);
});

test('backup: injury details are read by report ID, counters by their ID for every organisation and year', async () => {
  const w = await run();
  assert.deepEqual(w.json('report_private.json'), [{ id: 'r2', data: { injury: 'x' } }]);
  assert.deepEqual(w.json('counters.json').map((d: { id: string }) => d.id), ['inc_org_1_2026', 'ptw_org_2_2025']);
});

test('backup: one refused collection makes it incomplete, on the screen and in the manifest', async () => {
  const w = await run({ refuse: ['actions'] });
  assert.equal(w.result.exitCode, 1);
  assert.equal(w.json('manifest.json').complete, false);
  assert.deepEqual(w.json('manifest.json').failed, { actions: 'permission-denied' });
  assert.ok(!('actions.json' in w.files));
  assert.match(w.logs.join('\n'), /BACKUP INCOMPLETE/);
  assert.doesNotMatch(w.logs.join('\n'), /Backup complete/);
});

test('backup: without the reports or the organisations, what hangs on them is marked failed, not empty', async () => {
  const w = await run({ refuse: ['reports', 'organizations'] });
  assert.deepEqual(Object.keys(w.json('manifest.json').failed).sort(), ['counters', 'organizations', 'report_private', 'reports']);
  assert.ok(!('report_private.json' in w.files) && !('counters.json' in w.files));
});

test('backup: one private record that cannot be read is counted, and the others are still saved', async () => {
  const w = await run({ refuseGet: ['report_private/r1'] });
  assert.equal(w.result.exitCode, 1);
  assert.equal(w.json('report_private.json').length, 1);
  assert.match(w.json('manifest.json').failed.report_private, /^1 of 2 could not be read/);
});

test('backup: only the platform ADMIN, and nothing is created for anyone else', async () => {
  for (const role of ['ORG_ADMIN', 'HSE_MANAGER', null]) {
    const w = await run({ role });
    assert.equal(w.result.exitCode, 1, String(role));
    assert.deepEqual(w.steps, [], String(role));
  }
});

test('backup: the folder name is local time without characters Windows refuses', () => {
  assert.equal(folderName(new Date(2026, 0, 5, 3, 4, 5)), 'backup-2026-01-05_03-04-05');
});

test('backup: a folder inside the project is recognised, whatever the case on Windows', () => {
  assert.ok(isInside('/p/app', '/p/app', posix));
  assert.ok(isInside('/p/app', '/p/app/backups', posix));
  assert.ok(isInside('/p/app', '/p/app/..backups', posix));
  assert.ok(!isInside('/p/app', '/p', posix));
  assert.ok(!isInside('/p/app', '/p/app-backups', posix));
  assert.ok(isInside('D:\\Evirosafe\\evirosafe', 'd:\\evirosafe\\EVIROSAFE\\backups', win32));
  assert.ok(!isInside('D:\\Evirosafe\\evirosafe', 'D:\\Evirosafe\\backups', win32));
  assert.ok(!isInside('D:\\Evirosafe\\evirosafe', 'C:\\Users\\me\\evirosafe-backups', win32));
});

test('backup: the arguments', () => {
  assert.deepEqual(parseArgs(['--email', 'a@b.co', '--out', 'x']), { email: 'a@b.co', out: 'x', help: false, errors: [] });
  assert.equal(parseArgs(['--email', 'YOUR_ADMIN_EMAIL']).errors.length, 1);
  assert.equal(parseArgs(['--out']).errors.length, 1);
  assert.equal(parseArgs(['--delete']).errors.length, 1);
});

test('backup: the database\'s own value types survive as JSON', async () => {
  const load = createRequire(join(process.cwd(), 'package.json'));
  const { initializeApp, deleteApp } = load('firebase/app');
  const { Timestamp, GeoPoint, Bytes, doc, getFirestore } = load('firebase/firestore');
  const app = initializeApp({ projectId: 'demo-backup', apiKey: 'x' }, 'backup-types');
  try {
    const at = Timestamp.fromDate(new Date('2026-12-28T11:00:00.000Z'));
    const value = { at, where: new GeoPoint(24.5, 46.5), bin: Bytes.fromUint8Array(new Uint8Array([1, 2, 3])), ref: doc(getFirestore(app), 'reports/r1'), n: [NaN, -Infinity, 0, null, false, 'x'], map: { deep: [{ at }] } };
    const stamp = { __type__: 'timestamp', seconds: at.seconds, nanoseconds: 0, utc: '2026-12-28T11:00:00.000Z' };
    assert.deepEqual(JSON.parse(JSON.stringify(encodeValue(value))), {
      at: stamp,
      where: { __type__: 'geopoint', latitude: 24.5, longitude: 46.5 },
      bin: { __type__: 'bytes', base64: 'AQID' },
      ref: { __type__: 'reference', path: 'reports/r1' },
      n: [{ __type__: 'number', value: 'NaN' }, { __type__: 'number', value: '-Infinity' }, 0, null, false, 'x'],
      map: { deep: [{ at: stamp }] },
    });
  } finally { await deleteApp(app); }
  class Strange { a = 1; }
  assert.throws(() => encodeValue({ x: new Strange() }), /unknown kind of value \(Strange\)/);
  assert.throws(() => encodeValue({ x: undefined }), /unknown kind of value/);
});

test('backup: the rules let the platform ADMIN read what it copies, and refuse the listing of what it leaves out', () => {
  const clean = REAL.replace(/\/\/[^\n]*/g, '');
  const funcs = [...new Set([...clean.matchAll(/function\s+(\w+)\s*\(/g)].map(m => m[1]))].map(functionText).join('\n');
  const matches = ALL.map(c => parseMatch(c));
  const w = new World(funcs, matches);
  w.account('admin', { email: 'a@x.test', email_verified: true });
  w.pointer('admin', { docId: 'u-a', org_id: 'org_1', role: 'ADMIN', project_ids: [] } as never);
  // A document of another organisation, another project and another person: if the ADMIN may read it, no field limits them.
  for (const c of ALL) w.seed(`/${c}/d1`, { id: 'd1', org_id: 'org_other', project_id: 'p_other', user_id: 'someone', auth_uid: 'someone', email: 'o@x.test' });
  const listRule = (c: string) => matches[ALL.indexOf(c)].allows.find(a => a.ops.includes('list') || a.ops.includes('read'))?.expr.trim();
  for (const c of LISTED) {
    assert.ok(listRule(c) && listRule(c) !== 'false', `${c}: may be listed`);
    assert.ok(w.canRead('admin', `/${c}/d1`), `${c}: the ADMIN reads a document of another organisation`);
  }
  for (const c of BY_ID) assert.ok(w.canRead('admin', `/${c}/d1`), `${c}: the ADMIN reads one by ID`);
  for (const c of Object.keys(NOT_INCLUDED)) assert.ok(listRule(c) === 'false' || !w.canRead('admin', `/${c}/d1`), `${c}: the rules now allow it, so copy it`);
});

test('backup: the counter kinds are the ones the rules know', () => {
  const rule = /function counterIdOk\([\s\S]*?\n\s*\}/.exec(REAL.replace(/\/\/[^\n]*/g, ''))![0];
  assert.deepEqual([...new Set([...rule.matchAll(/'([a-z]+)_' \+ d\.org_id/g)].map(m => m[1]))].sort(), COUNTER_KINDS);
});

const lib = readFileSync(join(process.cwd(), 'scripts/backup-lib.mjs'), 'utf8');
const wrapper = readFileSync(join(process.cwd(), 'scripts/backup.mjs'), 'utf8');
const calls = (re: RegExp) => [...new Set([...wrapper.matchAll(re)].map(m => m[1]))].sort();

test('backup: the wrapper only reads the database, and only from the server', () => {
  assert.deepEqual(calls(/\bfs\.(\w+)/g), ['collection', 'doc', 'getDocFromServer', 'getDocsFromServer', 'getFirestore']);
  assert.match(wrapper, /const \{ getAuth, signInWithEmailAndPassword \} = await import\('firebase\/auth'\);/);
  assert.equal([...wrapper.matchAll(/import\('firebase\/firestore'\)/g)].length, 1);
});

test('backup: the password is asked for hidden, and the .env file is never read', () => {
  assert.match(wrapper, /ask\(`Password for [^`]*`, \{ hidden: true \}\)/);
  assert.doesNotMatch(wrapper, /console\.\w+\([^)]*\bpassword\b[^)]*\$\{/);
  for (const src of [lib, wrapper]) assert.ok(!/dotenv/i.test(src) && !/['"`][^'"`\n]*\.env(\.\w+)?['"`]/.test(src));
});

test('backup: the real command refuses a folder inside the project before it connects to anything', () => {
  const r = spawnSync(process.execPath, ['scripts/backup.mjs', '--email', 'a@b.co', '--out', 'inside-the-project'], { cwd: process.cwd(), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /is inside the project/);
  assert.doesNotMatch(r.stdout, /Password/);
});
