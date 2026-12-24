// Isolation between organisations, over the REAL rules text: every collection, every role of two organisations, run through the
// in-repo interpreter. It proves nobody reads or changes another organisation's documents.
// It does not prove the shape checks: the generated collections (reports, permits, actions, inspections, counters) refuse a
// minimal document from everybody, so the write checks below say nothing about them; their own suites (ptw, actions, incidents,
// inspections) prove their scoping with real documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { World, type Op } from './helpers/rulesSim';
import { REAL, functionText, parseMatch } from './helpers/identityRules';
import { NARROWED_READS, mayLoad } from '../src/lib/readAudience';

const clean = REAL.replace(/\/\/[^\n]*/g, '');
const FUNCS = [...new Set([...clean.matchAll(/function\s+(\w+)\s*\(/g)].map(m => m[1]))].map(functionText).join('\n');
const COLLECTIONS: string[] = (() => {
  const names: string[] = [];
  let depth = 0;
  const re = /match\s+\/(\w+)\/\{\w+\}\s*\{|[{}]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) { if (m[0] === '{') depth++; else if (m[0] === '}') depth--; else { if (depth === 2) names.push(m[1]); depth++; } }
  return names;
})();
/** organizations and users_by_uid are proven by tests/identity.rules.sim.test.ts, which knows their rules in detail. */
const SUBJECT = COLLECTIONS.filter(c => !['organizations', 'users_by_uid'].includes(c));
/** Readable by anyone who holds the code or the token (a get, never a list). */
const PUBLIC_BY_DESIGN = ['certificate_verifications', 'ptw_public'];
const ROLES = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD', 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
const OTHER_ORG_ROLES = ['ORG_ADMIN', 'WORKER', 'CLIENT_VIEWER'];
const uid1 = (r: string) => `uid-${r}`;
const uid2 = (r: string) => `uid-o2-${r}`;
type Doc = Record<string, unknown>;
const doc = (id: string, org: string, project: string): Doc => ({ id, org_id: org, project_id: project, user_id: org === 'org1' ? 'u-WORKER' : 'u-o2-WORKER', status: 'x', title: 'x' });

function accepts(w: World, uid: string, op: Op): boolean {
  const before = { ...w.docs };
  const r = w.commit(uid, [op], 0);
  w.docs = before;
  return r.ok;
}

interface Row { c: string; crossRead: string[]; crossWrite: string[]; readsOtherProject: string[]; honestWrites: Record<string, string> }
const ROWS: Row[] = (() => {
  const w = new World(FUNCS, COLLECTIONS.map(c => parseMatch(c)));
  for (const r of ROLES) { w.account(uid1(r), { email: `${r}@x.test`, email_verified: true }); w.pointer(uid1(r), { docId: `u-${r}`, org_id: 'org1', role: r, project_ids: ['proj'] } as never); }
  for (const r of OTHER_ORG_ROLES) { w.account(uid2(r), { email: `o2${r}@x.test`, email_verified: true }); w.pointer(uid2(r), { docId: `u-o2-${r}`, org_id: 'org2', project_ids: ['projB'], role: r } as never); }
  const rows: Row[] = [];
  for (const c of SUBJECT) {
    w.seed(`/${c}/d1`, doc('d1', 'org1', 'proj'));          // a document of organisation 1, in the project its people are on
    w.seed(`/${c}/d2`, doc('d2', 'org2', 'projB'));         // a document of organisation 2
    w.seed(`/${c}/dnp`, doc('dnp', 'org1', 'other'));       // a document of organisation 1 in a project nobody of theirs is on
    const first = (path: string, who: Array<[string, string]>) => who.filter(([u]) => w.canRead(u, path)).map(([, n]) => n);
    const orgOne: Array<[string, string]> = ROLES.map(r => [uid1(r), r]);
    const orgTwo: Array<[string, string]> = OTHER_ORG_ROLES.map(r => [uid2(r), `o2:${r}`]);
    const crossRead = [...first(`/${c}/d2`, orgOne.filter(([, n]) => n !== 'ADMIN')), ...first(`/${c}/d1`, orgTwo)];
    const crossWrite: string[] = [];
    const honestWrites: Record<string, string> = {};
    for (const r of ROLES) {
      let ops = '';
      if (accepts(w, uid1(r), { kind: 'set', path: `/${c}/new1`, data: doc('new1', 'org1', 'proj') })) ops += 'c';
      if (accepts(w, uid1(r), { kind: 'set', path: `/${c}/d1`, data: { ...doc('d1', 'org1', 'proj'), title: 'changed' } })) ops += 'u';
      if (accepts(w, uid1(r), { kind: 'delete', path: `/${c}/d1` })) ops += 'd';
      if (ops) honestWrites[r] = ops;
      if (r === 'ADMIN') continue; // the platform ADMIN works in every organisation
      if (accepts(w, uid1(r), { kind: 'set', path: `/${c}/new2`, data: doc('new2', 'org2', 'projB') })) crossWrite.push(`${r}:create`);
      if (accepts(w, uid1(r), { kind: 'set', path: `/${c}/d2`, data: { ...doc('d2', 'org2', 'projB'), title: 'changed' } })) crossWrite.push(`${r}:update`);
      if (accepts(w, uid1(r), { kind: 'delete', path: `/${c}/d2` })) crossWrite.push(`${r}:delete`);
    }
    for (const r of OTHER_ORG_ROLES) {
      if (accepts(w, uid2(r), { kind: 'set', path: `/${c}/d1`, data: { ...doc('d1', 'org1', 'proj'), title: 'changed' } })) crossWrite.push(`org2 ${r}:update`);
      if (accepts(w, uid2(r), { kind: 'delete', path: `/${c}/d1` })) crossWrite.push(`org2 ${r}:delete`);
    }
    rows.push({ c, crossRead, crossWrite, readsOtherProject: first(`/${c}/dnp`, orgOne), honestWrites });
  }
  return rows;
})();

/** PRIVACY DEBT that remains, pinned: every member of an organisation (a worker, a client viewer too) can read every document of these,
 *  whatever their role or project. Most are reference material workers need (signs, chemicals, templates, plans, PPE, courses); the two
 *  to fix are `projects` (a client viewer sees every project) and `training_records` (everyone's training). Nine registers were narrowed
 *  (lib/readAudience.ts) and are no longer here. Narrowing one is a decision: change the rules, then take it off this list. Adding a collection here is a
 *  decision as well; it should not happen by accident. */
const ORG_WIDE_READ = [
  'audits', 'checklist_templates', 'chemicals', 'contractor_companies', 'controlled_documents', 'corrective_actions', 'emergency_drills',
  'emergency_plans', 'ppe_items', 'projects', 'signs', 'training_courses', 'training_records',
];
/** What the lowest roles can write in the generic collections (a minimal document: see the note at the top), pinned: c create, u update, d delete. */
const LOW_ROLE_WRITES: Record<string, Record<string, string>> = {
  CLIENT_VIEWER: { audit_logs: 'c' },
  SAFETY_COORDINATOR: { audit_logs: 'c' },
  WORKER: { audit_logs: 'c', bbs_observations: 'c', checklist_runs: 'c', notifications: 'd' },
};

test('the rules were read in full, and the check is not vacuous: many collections accept an honest write of their own organisation', () => {
  assert.ok(COLLECTIONS.length >= 45, `only ${COLLECTIONS.length} collections found`);
  assert.equal(ROWS.length, SUBJECT.length);
  const writable = ROWS.filter(r => r.honestWrites.ORG_ADMIN?.includes('c')).length;
  assert.ok(writable >= 20, `only ${writable} collections accepted an honest create from an organisation administrator: the interpreter is not exercising the write rules`);
});

test('no role of one organisation reads a document of another: only the two get-by-token collections are open', () => {
  const open = ROWS.filter(r => r.crossRead.length).map(r => r.c).sort();
  assert.deepEqual(open, [...PUBLIC_BY_DESIGN].sort(), 'a collection other than the two get-by-token ones is readable across organisations');
});

test('no role of one organisation creates, changes or removes a document of another, in any collection', () => {
  const bad = ROWS.filter(r => r.crossWrite.length).map(r => `${r.c}: ${r.crossWrite.join(', ')}`);
  assert.deepEqual(bad, []);
});

test('pinned: the collections every member of an organisation can read whatever their project', () => {
  const now = ROWS.filter(r => !PUBLIC_BY_DESIGN.includes(r.c) && ROLES.every(x => r.readsOtherProject.includes(x))).map(r => r.c).sort();
  assert.deepEqual(now, [...ORG_WIDE_READ].sort(), 'the set of organisation-wide readable collections changed: if you narrowed one, take it off ORG_WIDE_READ; if you widened one, that needs a reason');
});

test('pinned: what the lowest roles can write in the generic collections', () => {
  for (const [role, expected] of Object.entries(LOW_ROLE_WRITES)) {
    const now = Object.fromEntries(ROWS.filter(r => r.honestWrites[role]).map(r => [r.c, r.honestWrites[role]]));
    assert.deepEqual(now, expected, `${role} can now write something different`);
  }
});

test('the loader asks only for what the rules give: mayLoad equals the interpreter for every role and every collection', () => {
  for (const r of ROWS) {
    if (NARROWED_READS[r.c]) {
      assert.deepEqual(ROLES.filter(x => mayLoad(x, r.c)), ROLES.filter(x => r.readsOtherProject.includes(x)), `${r.c}: lib/readAudience.ts and firestore.rules disagree`);
    } else {
      assert.deepEqual(ROLES.filter(x => mayLoad(x, r.c)), ROLES, `${r.c} is not narrowed, so every role loads it`);
    }
  }
  assert.equal(Object.keys(NARROWED_READS).length, 9);
});
