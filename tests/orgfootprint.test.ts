// The read-only organisation report (scripts/org-footprint-lib.mjs) against an in-memory database, and source checks that its
// command-line wrapper can only read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOT_IN_LIMIT, collectionsInRules, dateText, parseArgs, runFootprint } from '../scripts/org-footprint-lib.mjs';

type Doc = Record<string, any>;
const ORGS: Doc[] = [
  { id: 'org_1', name: 'Main Company', status: 'active', created_at: '2026-01-10T08:00:00.000Z' },
  { id: 'org_a', name: 'Test A', status: 'active', created_at: '2026-11-02T08:00:00.000Z' },
  { id: 'org_b', name: 'Test B', status: 'active', created_at: '2026-11-03T08:00:00.000Z' },
];
const ONE = { org_id: 'org_1' };
const DATA: Record<string, Doc[]> = {
  projects: [{ ...ONE }, { ...ONE }, { ...ONE }, { org_id: 'org_b' }, { org_id: 'org_b' }, { org_id: 'org_gone' }],
  users: [{ id: 'u1', ...ONE }, { id: 'u2', ...ONE }, { id: 'uB', org_id: 'org_b' }],
  reports: [{ ...ONE }, { ...ONE }, { ...ONE }, { ...ONE }, { ...ONE }, {}, {}],
  inspections: [
    { id: 'old1', ...ONE, title: 'Daily walk', status: 'Completed', date: '2026-12-13' },
    { id: 'new1', ...ONE, number: 'INS-2026-0001', title: 'A numbered one' },
  ],
  audits: [{ id: 'au1', ...ONE, title: 'Audit one', status: 'Completed' }, { id: 'au2', ...ONE, title: 'Audit two', status: 'In Progress' }],
  checklist_runs: [{ id: 'r1', ...ONE, template_id: 'tpl_a', status: 'Completed' }, { id: 'r2', ...ONE, template_id: 'tpl_b' }, { id: 'r3', ...ONE, template_id: 'tpl_c' }],
  counters: [{ id: 'ins_org_b_2026', org_id: 'org_b', year: 2026, value: 1 }],
  notifications: [],
};
const USERS: Record<string, Doc[]> = { org_b: [{ id: 'uB', email: 'b@example.test', role: 'WORKER', status: 'active', auth_uid: 'authB' }] };

function fake(o: { pointer?: Doc | null; orgs?: Doc[]; data?: Record<string, Doc[]>; refuse?: string[] } = {}) {
  const data = o.data ?? DATA;
  const refuse = new Set(o.refuse ?? []);
  const logs: string[] = [];
  const calls: string[] = [];
  const io = {
    log: (m: string) => { logs.push(m); },
    projectId: 'test-project',
    getPointer: async () => (o.pointer === undefined ? { docId: 'u1', org_id: 'org_1', role: 'ADMIN' } : o.pointer),
    listOrganizations: async () => (o.orgs ?? ORGS).map(x => ({ ...x })),
    listCollections: async () => ['organizations', 'users_by_uid', ...Object.keys(data)],
    count: async (c: string, f: any) => {
      calls.push(`count:${c}:${f.all ? 'all' : f.orgId ? 'org' : 'notIn'}`);
      if (refuse.has(c)) return { error: 'permission-denied' };
      const docs = data[c] ?? [];
      if (f.all) return docs.length;
      if (f.orgId) return docs.filter(d => d.org_id === f.orgId).length;
      return docs.filter(d => d.org_id !== undefined && !f.notIn.includes(d.org_id)).length;
    },
    listUsers: async (orgId: string) => { calls.push(`users:${orgId}`); return USERS[orgId] ?? []; },
    listOldRecords: async (orgId: string) => {
      calls.push(`old:${orgId}`);
      const recs = (data.inspections ?? []).filter(d => d.org_id === orgId);
      return { inspections: recs.filter(d => !d.number), audits: (data.audits ?? []).filter(d => d.org_id === orgId), runs: (data.checklist_runs ?? []).filter(d => d.org_id === orgId), numbered: recs.filter(d => d.number).length };
    },
  };
  return { io, logs, calls, text: () => logs.join('\n') };
}
const run = (f: ReturnType<typeof fake>, argv: string[] = []) => runFootprint({ args: parseArgs(['--email', 'admin@example.test', ...argv]), uid: 'uid1', email: 'admin@example.test', io: f.io });

test('the report: keep your own organisation, call an empty one a shell, list what the others hold', async () => {
  const f = fake();
  const r = await run(f);
  const out = f.text();
  assert.equal(r.exitCode, 0);
  assert.match(out, /READ-ONLY: nothing is written/);
  assert.match(out, /Project test-project/);
  assert.match(out, /org_1 +Main Company +active +2026-01-10 +KEEP \(your own organisation\)/);
  assert.match(out, /org_a +Test A +active +2026-11-02 +EMPTY SHELL: only the organisation document/);
  assert.match(out, /org_b +Test B +active +2026-11-03 +HAS DATA: 4 documents in 3 collections/);
  assert.match(out, /projects \.+ 2/);
  assert.match(out, /users \.+ 1/);
  assert.match(out, /counters \.+ 1/);
  assert.match(out, /uB {2}b@example\.test {2}WORKER {2}active {2}auth_uid authB/, 'the people of a test organisation, with their sign-in id');
  assert.ok(!out.includes('org_1  Main Company  ('), 'no detail block for the organisation you keep');
  assert.ok(!calls(f).includes('users:org_1') && !calls(f).includes('users:org_a'), 'people are listed only for organisations that hold data');
  assert.match(out, /not an existing organisation[^\n]*: projects 1\n/);
  assert.match(out, /no org_id at all[^\n]*: reports 2\n/);
  assert.match(out, /old inspections: 1\n +old1 +Daily walk +Completed +2026-12-13/);
  assert.match(out, /old audits: 2/);
  assert.match(out, /old checklist runs: 3/);
  assert.match(out, /numbered inspections \(the new system; never remove these\): 1/);
  assert.ok(!out.includes('A numbered one'), 'numbered records are counted, never listed as old');
  assert.ok(out.trimEnd().endsWith('then run this report again.'));
  assert.match(out, /Nothing was written\./);
  assert.deepEqual(r.summary!.map((s: any) => [s.id, s.kept, s.docs]), [['org_1', true, 17], ['org_a', false, 0], ['org_b', false, 4]]);
});
const calls = (f: ReturnType<typeof fake>) => f.calls;

test('the report: the organisations and the pointers are not counted as data', async () => {
  const f = fake();
  await run(f);
  assert.ok(!f.calls.some(c => c.startsWith('count:organizations') || c.startsWith('count:users_by_uid')));
});

test('the report: a collection the database refuses is named, and an organisation is then only "no data found", never "empty"', async () => {
  const f = fake({ refuse: ['counters'] });
  const r = await run(f);
  const out = f.text();
  assert.match(out, /org_a .*NO DATA FOUND, but 1 collection could not be counted/);
  assert.ok(!out.includes('EMPTY SHELL'));
  assert.match(out, /org_b .*HAS DATA: 3 documents in 2 collections/);
  assert.match(out, /Not counted \(the database refused the query\): counters \(permission-denied\)/);
  assert.deepEqual(r.refused, ['counters']);
});

test('the report: only the platform ADMIN may run it', async () => {
  for (const role of ['ORG_ADMIN', 'HSE_MANAGER', 'WORKER']) {
    const f = fake({ pointer: { docId: 'u9', org_id: 'org_1', role } });
    const r = await run(f);
    assert.equal(r.exitCode, 1, role);
    assert.match(f.text(), /needs the platform ADMIN login/);
    assert.equal(f.calls.length, 0, `${role}: nothing was read`);
  }
  const none = fake({ pointer: null });
  assert.equal((await run(none)).exitCode, 1);
  assert.match(none.text(), /has no user record/);
});

test('the report: --keep marks another organisation to keep, lists its old records, and warns about an unknown one', async () => {
  const f = fake();
  await run(f, ['--keep', 'org_b', '--keep', 'org_zzz']);
  const out = f.text();
  assert.match(out, /org_b .*KEEP \(--keep\)/);
  assert.ok(!out.includes('org_b  Test B  ('), 'no detail block for a kept organisation');
  assert.match(out, /In org_b \(kept\)/);
  assert.match(out, /Note: --keep org_zzz is not an organisation that exists\./);
});

test('the report: with more organisations than not-in allows, the leftover check is skipped and says so', async () => {
  const many = Array.from({ length: NOT_IN_LIMIT + 1 }, (_, i) => ({ id: `org_${i}`, name: `N${i}`, status: 'active', created_at: `2026-0${(i % 9) + 1}-01T00:00:00.000Z` }));
  const f = fake({ orgs: many, pointer: { docId: 'u1', org_id: 'org_0', role: 'ADMIN' } });
  await run(f);
  assert.match(f.text(), /not checked \(more than 10 organisations/);
  assert.ok(!f.calls.some(c => c.endsWith(':notIn')), 'no not-in query was sent');
  const few = fake();
  await run(few);
  assert.ok(few.calls.some(c => c.endsWith(':notIn')), 'with few organisations it is sent');
});

test('the report: an organisation with a single document is not an empty shell', async () => {
  const f = fake({ orgs: [ORGS[0], { id: 'org_c', name: 'Test C', status: 'active', created_at: '2026-11-04T00:00:00.000Z' }], data: { notifications: [{ org_id: 'org_c' }], projects: [{ org_id: 'org_1' }] } });
  await run(f);
  assert.match(f.text(), /org_c .*HAS DATA: 1 document in 1 collection\n/);
});

test('the report: organisations are listed oldest first, whatever order the database returns them in', async () => {
  const f = fake({ orgs: [...ORGS].reverse() });
  await run(f);
  const out = f.text();
  assert.ok(out.indexOf('org_1 ') < out.indexOf('org_a ') && out.indexOf('org_a ') < out.indexOf('org_b '));
});

test('the report: no organisations at all', async () => {
  const f = fake({ orgs: [] });
  const r = await run(f);
  assert.equal(r.exitCode, 0);
  assert.match(f.text(), /No organisations found\./);
});

test('dateText: an ISO string, milliseconds, a timestamp object, junk', () => {
  assert.equal(dateText('2026-12-13T10:00:00.000Z'), '2026-12-13');
  assert.equal(dateText(Date.UTC(2026, 11, 13, 12)), '2026-12-13');
  assert.equal(dateText({ toDate: () => new Date(Date.UTC(2026, 11, 13, 12)) }), '2026-12-13');
  assert.equal(dateText({ seconds: Date.UTC(2026, 11, 13, 12) / 1000 }), '2026-12-13');
  assert.equal(dateText(undefined), '');
  assert.equal(dateText({}), '');
  assert.equal(dateText(''), '');
});

test('collectionsInRules: top-level collections only, comments and nested matches ignored', () => {
  const text = [
    "rules_version = '2';", 'service cloud.firestore {', '  match /databases/{database}/documents {',
    '    // match /commented/{id} { }', '    match /alpha/{id} {', '      allow read: if true;', '      match /nested/{nid} { allow read: if true; }', '    }',
    '    function f() { return {}; }',
    '    match /beta/{id} { allow read: if get(/databases/$(database)/documents/alpha/$(id)).data != {}; }', '    match /{document=**} { allow read: if false; }',
    '  }', '}',
  ].join('\n');
  assert.deepEqual(collectionsInRules(text), ['alpha', 'beta']);
  const real = collectionsInRules(readFileSync(join(process.cwd(), 'firestore.rules'), 'utf8'));
  for (const c of ['reports', 'inspections', 'audits', 'checklist_runs', 'users', 'users_by_uid', 'organizations', 'counters', 'notifications', 'projects']) assert.ok(real.includes(c), `${c} is in the real rules`);
  assert.ok(real.length > 40 && new Set(real).size === real.length);
});

test('parseArgs: the email, repeated --keep, help, and the mistakes', () => {
  const a = parseArgs(['--email', 'admin@example.test', '--keep', 'org_2', '--keep', 'org_3']);
  assert.deepEqual([a.email, a.keep, a.errors], ['admin@example.test', ['org_2', 'org_3'], []]);
  assert.equal(parseArgs(['--help']).help, true);
  assert.match(parseArgs(['--email', 'YOUR_ADMIN_EMAIL']).errors[0], /is not an email address/);
  assert.match(parseArgs(['--keep']).errors[0], /--keep needs a value/);
  assert.match(parseArgs(['--bogus']).errors[0], /unknown option --bogus/);
});

// ─── the wrapper can only read ──────────────────────────────────────────────

const lib = readFileSync(join(process.cwd(), 'scripts/org-footprint-lib.mjs'), 'utf8');
const wrapper = readFileSync(join(process.cwd(), 'scripts/org-footprint.mjs'), 'utf8');

test('the wrapper uses only reading calls of the database, and no data-changing call of the sign-in', () => {
  const READS = ['getFirestore', 'doc', 'getDoc', 'getDocs', 'collection', 'query', 'where', 'getCountFromServer'];
  const used = [...new Set([...wrapper.matchAll(/\bfs\.(\w+)/g)].map(m => m[1]))];
  assert.ok(used.length > 0);
  assert.deepEqual(used.filter(n => !READS.includes(n)), [], 'a call of the database that is not a read');
  const imported = (pkg: string) => (wrapper.match(new RegExp(`const \\{([^}]*)\\} = await import\\('${pkg}'\\)`)) ?? [, ''])[1].split(',').map(s => s.trim()).filter(Boolean).sort();
  assert.deepEqual(imported('firebase/auth'), ['getAuth', 'signInWithEmailAndPassword']);
  assert.deepEqual(imported('firebase/app'), ['deleteApp', 'initializeApp']);
  assert.match(wrapper, /await import\('firebase\/firestore'\)/);
  for (const src of [lib, wrapper]) assert.ok(!/\b(setDoc|updateDoc|deleteDoc|addDoc|writeBatch|runTransaction|deleteUser|updateProfile|updateEmail|updatePassword|sendPasswordResetEmail|createUserWithEmailAndPassword|deleteField|serverTimestamp)\b/.test(src));
});

test('the wrapper asks for the password hidden, never prints it, and never reads the .env file', () => {
  assert.match(wrapper, /Password for \$\{args\.email\}[^`]*`, \{ hidden: true \}/);
  assert.ok(!/console\.\w+\([^;]*password/i.test(wrapper), 'the password is never printed');
  for (const src of [lib, wrapper]) assert.ok(!/dotenv/i.test(src) && !/['"`][^'"`\n]*\.env(\.\w+)?['"`]/.test(src), 'a file named .env is never read (the app\'s own config is read from src/firebase.ts or from the environment)');
});

test('the wrapper hands the report only old-shape inspections (a record with a number is a numbered one)', () => {
  assert.match(wrapper, /inspections: records\.filter\(d => !d\.number\)/);
  assert.match(wrapper, /numbered: records\.filter\(d => d\.number\)\.length/);
});
