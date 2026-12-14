// The identity lock, run through the in-repo Firestore rules interpreter against the REAL text of firestore.rules.
// Every other rule asks the users_by_uid pointer who is calling, so the pointer must never say more than the person's users
// record says, and the record may only be written by an administrator (a person edits their own profile fields and claims
// their own invite, nothing else). This suite proves that, and proves the honest flows the app really makes still go through:
// sign-up, invite, a role or project change, removing a person. The sign-in email the rules compare (request.auth.token.email)
// is modelled with World.account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { World, type Op } from './helpers/rulesSim';
import { rules } from './helpers/ptwFixtures';
import { canGrantRole, canManageUserRecord } from '../src/lib/identity';

const REAL = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
const IDENTITY = ['users_by_uid', 'users', 'organizations'] as const;

// ─── reading the real text ─────────────────────────────────────────────────

function bodyAfter(text: string, open: number): { body: string; end: number } {
  let depth = 1;
  let i = open;
  while (i < text.length && depth > 0) { const c = text[i++]; if (c === '{') depth++; else if (c === '}') depth--; }
  return { body: text.slice(open, i - 1), end: i };
}
function blocksOf(coll: string): Array<{ at: number; wild: string; body: string }> {
  const out: Array<{ at: number; wild: string; body: string }> = [];
  const re = new RegExp(`match /${coll}/\\{(\\w+)\\}\\s*\\{`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(REAL))) out.push({ at: m.index, wild: m[1], body: bodyAfter(REAL, m.index + m[0].length).body });
  return out;
}
function generatedRanges(): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /\/\/ >>> (\w+):/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(REAL))) {
    const end = REAL.indexOf(`// <<< ${m[1]}`, m.index);
    assert.ok(end > 0, `the generated section ${m[1]} has no end marker`);
    out.push([m.index, end]);
  }
  return out;
}
function functionText(name: string): string {
  const m = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{`).exec(REAL);
  assert.ok(m, `function ${name} is missing from firestore.rules`);
  return REAL.slice(m.index, bodyAfter(REAL, m.index + m[0].length).end);
}
function parseMatch(coll: string): { path: string; allows: Array<{ ops: string[]; expr: string }> } {
  const found = blocksOf(coll);
  assert.equal(found.length, 1, `${coll}: expected one match block in firestore.rules, found ${found.length}`);
  const allows: Array<{ ops: string[]; expr: string }> = [];
  for (const stmt of found[0].body.replace(/\/\/[^\n]*/g, '').split(';')) {
    if (!stmt.trim()) continue;
    const m = /^\s*allow\s+([a-z, ]+?)\s*:\s*if\s+([\s\S]+?)\s*$/.exec(stmt);
    assert.ok(m, `${coll}: cannot read the statement "${stmt.trim()}"`);
    const ops: string[] = [];
    for (const o of (m as RegExpExecArray)[1].split(',').map(s => s.trim())) { if (o === 'write') ops.push('create', 'update', 'delete'); else ops.push(o); }
    allows.push({ ops, expr: (m as RegExpExecArray)[2].replace(/\s+/g, ' ') });
  }
  return { path: `/${coll}/{${found[0].wild}}`, allows };
}

// The helpers come from the REAL text, so they cannot drift. The one exception is the exists() guard in isOrgScoped, which the
// interpreter cannot run: it is removed from the real function, and the test fails if that line is not exactly what it expects.
const EXISTS_GUARD = 'exists(/databases/$(database)/documents/users_by_uid/$(request.auth.uid)) &&';
const ORG_SCOPED = (() => {
  const t = functionText('isOrgScoped');
  assert.equal(t.split(EXISTS_GUARD).length, 2, 'isOrgScoped no longer has the exists() guard this test removes');
  return t.replace(EXISTS_GUARD, '');
})();
const FUNCS = rules.functions + '\n'
  + ['myOrgId', 'myRole', 'isAdmin', 'userOf', 'ptrCopiesUser', 'userIsAccount', 'adminMayTouchPointer', 'selfChangesOnlyProfile', 'selfActivates', 'adminChangesUser']
    .map(functionText).join('\n') + '\n' + ORG_SCOPED;
const MATCHES = IDENTITY.map(parseMatch);

// ─── people, records, writes ───────────────────────────────────────────────

const ORG = 'org1';
const OTHER = 'org2';
/** Every role the app has, plus one the organisation could define itself. All are members of org1 and project `proj`. */
const ROLES = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD', 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
const NON_ADMIN = ROLES.filter(r => r !== 'ADMIN' && r !== 'ORG_ADMIN');
const isAdminRole = (r: string) => r === 'ADMIN' || r === 'ORG_ADMIN';
const uidOf = (r: string) => `uid-${r}`;
const docOf = (r: string) => `u-${r}`;
const emailOf = (r: string) => `${r.toLowerCase()}@example.test`;
const rec = (role: string, over: Record<string, any> = {}): Record<string, any> =>
  ({ id: docOf(role), org_id: ORG, email: emailOf(role), name: role, role, status: 'active', auth_uid: uidOf(role), project_ids: ['proj'], preferences: { language: 'en' }, ...over });
const ptr = (role: string, over: Record<string, any> = {}): Record<string, any> =>
  ({ docId: docOf(role), org_id: ORG, role, project_ids: ['proj'], ...over });
const INVITED = { id: 'u-invited', org_id: ORG, email: 'invited@example.test', name: 'New Hire', role: 'SUPERVISOR', status: 'invited', project_ids: ['proj'] };

function newWorld(): World {
  const w = new World(FUNCS, [...rules.matches, ...MATCHES]);
  for (const r of ROLES) { w.account(uidOf(r), { email: emailOf(r) }); w.pointer(uidOf(r), ptr(r) as any); w.seed(`/users/${docOf(r)}`, rec(r)); }
  // The other organisation: an administrator and a worker.
  for (const r of ['ORG_ADMIN', 'WORKER']) {
    const uid = `uid-o2-${r}`;
    const id = `u-o2-${r}`;
    const email = `o2-${r.toLowerCase()}@example.test`;
    w.account(uid, { email });
    w.pointer(uid, { docId: id, org_id: OTHER, role: r, project_ids: ['projB'] });
    w.seed(`/users/${id}`, rec(r, { id, org_id: OTHER, email, auth_uid: uid, project_ids: ['projB'] }));
  }
  // An invited person: a record and no account yet; and the new account that is about to claim it, with no pointer yet.
  w.seed('/users/u-invited', { ...INVITED });
  w.account('uid-new', { email: INVITED.email });
  w.seed(`/organizations/${ORG}`, { id: ORG, name: 'One', status: 'active' });
  w.seed(`/organizations/${OTHER}`, { id: OTHER, name: 'Two', status: 'active' });
  return w;
}

const putPtr = (uid: string, data: Record<string, any>): Op => ({ kind: 'set', path: `/users_by_uid/${uid}`, data });
const delPtr = (uid: string): Op => ({ kind: 'delete', path: `/users_by_uid/${uid}` });
const putUser = (id: string, data: Record<string, any>): Op => ({ kind: 'set', path: `/users/${id}`, data });
const delUser = (id: string): Op => ({ kind: 'delete', path: `/users/${id}` });
const putOrg = (id: string, data: Record<string, any>): Op => ({ kind: 'set', path: `/organizations/${id}`, data });
const delOrg = (id: string): Op => ({ kind: 'delete', path: `/organizations/${id}` });

/** Would the database accept this one write from this account? The database is left as it was. */
function accepts(w: World, uid: string | null, op: Op): boolean {
  const before = { ...w.docs };
  const r = w.commit(uid, [op], 0);
  w.docs = before;
  return r.ok === true;
}
/** A write that must go through (and does stay): for the flows below. */
function must(w: World, uid: string, op: Op, what: string) {
  const r = w.commit(uid, [op], 0);
  assert.ok(r.ok === true, `${what}: ${r.ok === false ? r.why : ''}`);
}

// ─── the text ──────────────────────────────────────────────────────────────

test('firestore.rules: one block each for the pointer, the users and the organisations, outside the generated sections, and the old open rules are gone', () => {
  const ranges = generatedRanges();
  for (const coll of IDENTITY) {
    const found = blocksOf(coll);
    assert.equal(found.length, 1, `${coll}: expected one match block, found ${found.length} (a second block would be ORed with the first)`);
    assert.ok(!ranges.some(([a, b]) => found[0].at > a && found[0].at < b), `${coll}: this block sits inside a generated section, where npm run gen:rules would erase it`);
  }
  assert.ok(!/allow read, write: if isSignedIn\(\) && request\.auth\.uid == uid/.test(REAL), 'the pointer is writable by its owner with no checks again');
  const orgs = parseMatch('organizations');
  assert.notEqual(orgs.allows.find(a => a.ops.includes('create'))?.expr, 'isSignedIn()', 'any signed-in person can create an organisation again');
});

// ─── reading ───────────────────────────────────────────────────────────────

test('reading: a pointer only by its owner; a record by its account or its organisation; an organisation by its members and the platform ADMIN', () => {
  const w = newWorld();
  for (const r of ROLES) {
    assert.equal(w.canRead(uidOf(r), `/users_by_uid/${uidOf(r)}`, 0), true, `${r} reads their own pointer`);
    for (const other of ROLES.filter(x => x !== r)) assert.equal(w.canRead(uidOf(other), `/users_by_uid/${uidOf(r)}`, 0), false, `${other} reading the pointer of ${r}`);
    assert.equal(w.canRead(`uid-o2-ORG_ADMIN`, `/users_by_uid/${uidOf(r)}`, 0), false, `an administrator of another organisation reading the pointer of ${r}`);
    assert.equal(w.canRead(uidOf(r), `/users/${docOf('WORKER')}`, 0), true, `${r} reads a record of their organisation`);
    assert.equal(w.canRead(uidOf(r), '/users/u-o2-WORKER', 0), r === 'ADMIN', `${r} reading a record of another organisation`);
    assert.equal(w.canRead(uidOf(r), `/organizations/${ORG}`, 0), true, `${r} reads their organisation`);
    assert.equal(w.canRead(uidOf(r), `/organizations/${OTHER}`, 0), r === 'ADMIN', `${r} reading another organisation`);
  }
  assert.equal(w.canRead(null, `/users_by_uid/${uidOf('WORKER')}`, 0), false, 'signed out, pointer');
  assert.equal(w.canRead(null, `/users/${docOf('WORKER')}`, 0), false, 'signed out, record');
  assert.equal(w.canRead(null, `/organizations/${ORG}`, 0), false, 'signed out, organisation');
});

// ─── the pointer ───────────────────────────────────────────────────────────

test('a person cannot write a role, an organisation or a project into their own pointer', () => {
  for (const role of ROLES) {
    const w = newWorld();
    const u = uidOf(role);
    assert.equal(accepts(w, u, putPtr(u, ptr(role))), true, `${role}: control, an exact copy of their own record`);
    for (const forged of ROLES.filter(r => r !== role)) assert.equal(accepts(w, u, putPtr(u, ptr(role, { role: forged }))), false, `${role} forging the role ${forged}`);
    assert.equal(accepts(w, u, putPtr(u, ptr(role, { org_id: OTHER }))), false, `${role} forging another organisation`);
    assert.equal(accepts(w, u, putPtr(u, ptr(role, { project_ids: ['proj', 'proj2'] }))), false, `${role} adding a project`);
    assert.equal(accepts(w, u, putPtr(u, ptr(role, { project_ids: [] }))), false, `${role} dropping the projects (not an exact copy)`);
    assert.equal(accepts(w, u, putPtr(u, { ...ptr(role), is_admin: true })), false, `${role} adding a field`);
    assert.equal(accepts(w, u, putPtr(u, { docId: docOf(role), org_id: ORG })), false, `${role} leaving the role out`);
    if (role !== 'ADMIN') assert.equal(accepts(w, u, putPtr(u, ptr('ADMIN'))), false, `${role} pointing at the platform administrator's record, copied exactly`);
  }
});

test('a new account cannot forge its pointer, and cannot point at somebody else\'s record', () => {
  const w = newWorld();
  const honest = ptr('SUPERVISOR', { docId: 'u-invited' });
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', honest)), true, 'control: the invited person, an exact copy of the invite');
  for (const forged of ROLES.filter(r => r !== 'SUPERVISOR')) assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { ...honest, role: forged })), false, `forging the role ${forged}`);
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { ...honest, org_id: OTHER })), false, 'forging another organisation');
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { ...honest, project_ids: ['proj', 'proj2'] })), false, 'adding a project');
  // Somebody else's record: linked to another account, or unlinked with another email.
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', ptr('ADMIN'))), false, 'a record linked to another account, copied exactly');
  w.seed('/users/u-other-invite', { ...INVITED, id: 'u-other-invite', email: 'someone-else@example.test' });
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { docId: 'u-other-invite', org_id: ORG, role: 'SUPERVISOR', project_ids: ['proj'] })), false, 'an unlinked record with another email');
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { docId: 'u-ghost', org_id: ORG, role: 'SUPERVISOR', project_ids: ['proj'] })), false, 'a record that does not exist');
  // A record linked to another account is not claimable by email, even when it carries this account's email (an administrator corrected it).
  w.seed('/users/u-linked-elsewhere', { ...INVITED, id: 'u-linked-elsewhere', role: 'HSE_MANAGER', auth_uid: uidOf('WORKER') });
  assert.equal(accepts(w, 'uid-new', putPtr('uid-new', { docId: 'u-linked-elsewhere', org_id: ORG, role: 'HSE_MANAGER', project_ids: ['proj'] })), false, 'a record linked to another account that carries my email');
  // A pointer must name an organisation, even when the record names none.
  w.seed('/users/u-noorg', { id: 'u-noorg', email: 'noorg@example.test', name: 'No Org', role: 'WORKER', status: 'invited', project_ids: [] });
  w.account('uid-noorg', { email: 'noorg@example.test' });
  assert.equal(accepts(w, 'uid-noorg', putPtr('uid-noorg', { docId: 'u-noorg', role: 'WORKER', project_ids: [] })), false, 'a pointer that names no organisation');
  assert.equal(accepts(w, 'uid-new', putPtr(uidOf('WORKER'), ptr('WORKER', { project_ids: ['proj'] }))), false, 'writing somebody else\'s pointer, even as an exact copy');
  assert.equal(accepts(w, 'uid-new', putPtr('uid-ghost', honest)), false, 'a pointer for an account that is not yours');
});

test('administrators keep the pointers of their organisation in step; nobody else touches another person\'s pointer', () => {
  // The app's order: the record changes first, then the pointer is rewritten as an exact copy of it.
  for (const actor of ROLES) {
    const w = newWorld();
    w.seed(`/users/${docOf('WORKER')}`, rec('WORKER', { role: 'HSE_MANAGER' }));
    const asRecord = ptr('WORKER', { role: 'HSE_MANAGER' });
    // The owner may re-copy their own record too (that is how a pointer catches up); an administrator of the organisation may; nobody else.
    assert.equal(accepts(w, uidOf(actor), putPtr(uidOf('WORKER'), asRecord)), isAdminRole(actor) || actor === 'WORKER', `${actor}: rewriting the worker's pointer as a copy of the changed record`);
    // Not a copy: the record still says WORKER. Nobody, the platform ADMIN included.
    const w2 = newWorld();
    assert.equal(accepts(w2, uidOf(actor), putPtr(uidOf('WORKER'), asRecord)), false, `${actor}: writing a role the record does not have`);
    // The pointer of a record linked to a different account.
    assert.equal(accepts(w, uidOf(actor), putPtr(uidOf('WORKER'), ptr('HSE_MANAGER'))), false, `${actor}: pointing the worker's pointer at another person's record`);
    // Creating a pointer for an account that has none is the owner's alone.
    assert.equal(accepts(w, uidOf(actor), putPtr('uid-ghost', ptr('WORKER'))), false, `${actor}: creating a pointer for somebody else`);
  }
  // An ADMIN pointer is the platform ADMIN's to write, in either direction, even as an exact copy of the record.
  const dem = newWorld();
  dem.seed(`/users/${docOf('ADMIN')}`, rec('ADMIN', { role: 'HSE_MANAGER' }));
  assert.equal(accepts(dem, uidOf('ORG_ADMIN'), putPtr(uidOf('ADMIN'), ptr('ADMIN', { role: 'HSE_MANAGER' }))), false, 'an organisation administrator rewriting the pointer of a platform ADMIN whose record was demoted');
  assert.equal(accepts(dem, uidOf('ADMIN'), putPtr(uidOf('ADMIN'), ptr('ADMIN', { role: 'HSE_MANAGER' }))), true, 'the platform ADMIN does');
  const pro = newWorld();
  pro.seed(`/users/${docOf('WORKER')}`, rec('WORKER', { role: 'ADMIN' }));
  assert.equal(accepts(pro, uidOf('ORG_ADMIN'), putPtr(uidOf('WORKER'), ptr('WORKER', { role: 'ADMIN' }))), false, 'an organisation administrator writing an ADMIN pointer');
  assert.equal(accepts(pro, uidOf('ADMIN'), putPtr(uidOf('WORKER'), ptr('WORKER', { role: 'ADMIN' }))), true, 'the platform ADMIN does');
  // Across organisations and for the platform ADMIN.
  const w = newWorld();
  w.seed('/users/u-o2-WORKER', rec('WORKER', { id: 'u-o2-WORKER', org_id: OTHER, email: 'o2-worker@example.test', auth_uid: 'uid-o2-WORKER', role: 'SUPERVISOR', project_ids: ['projB'] }));
  const o2 = { docId: 'u-o2-WORKER', org_id: OTHER, role: 'SUPERVISOR', project_ids: ['projB'] };
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), putPtr('uid-o2-WORKER', o2)), false, 'an organisation administrator of org1 rewriting an org2 pointer');
  assert.equal(accepts(w, 'uid-o2-ORG_ADMIN', putPtr('uid-o2-WORKER', o2)), true, 'the administrator of org2 does');
  assert.equal(accepts(w, uidOf('ADMIN'), putPtr('uid-o2-WORKER', o2)), true, 'the platform ADMIN does');
  w.seed(`/users/${docOf('ADMIN')}`, rec('ADMIN', { project_ids: ['proj', 'proj2'] }));
  const adminPtr = ptr('ADMIN', { project_ids: ['proj', 'proj2'] });
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), putPtr(uidOf('ADMIN'), adminPtr)), false, 'an organisation administrator rewriting the platform ADMIN\'s pointer');
  assert.equal(accepts(w, uidOf('ADMIN'), putPtr(uidOf('ADMIN'), adminPtr)), true, 'the platform ADMIN rewriting their own');
});

test('removing a person removes their pointer: the owner, an administrator of the organisation, the platform ADMIN; nobody else', () => {
  for (const actor of ROLES) {
    const w = newWorld();
    assert.equal(accepts(w, uidOf(actor), delPtr(uidOf('WORKER'))), isAdminRole(actor) || actor === 'WORKER', `${actor}: deleting the worker's pointer`);
    assert.equal(accepts(w, uidOf(actor), delPtr(uidOf('ADMIN'))), actor === 'ADMIN', `${actor}: deleting the platform ADMIN's pointer`);
    assert.equal(accepts(w, uidOf(actor), delPtr('uid-o2-WORKER')), actor === 'ADMIN', `${actor}: deleting another organisation's pointer`);
  }
  assert.equal(accepts(newWorld(), 'uid-o2-ORG_ADMIN', delPtr('uid-o2-WORKER')), true, 'the administrator of org2 deleting their own worker\'s pointer');
  assert.equal(accepts(newWorld(), null, delPtr(uidOf('WORKER'))), false, 'signed out');
});

// ─── sign-up: claiming an invite ───────────────────────────────────────────

test('sign-up: the invited person activates the record and writes the pointer, exactly as the app does; nobody else can claim an invite', () => {
  const w = newWorld();
  const activate = { ...INVITED, status: 'active', auth_uid: 'uid-new', name: 'New Hire' };
  must(w, 'uid-new', { kind: 'update', path: '/users/u-invited', data: activate }, 'step 1: activate the record (status, auth_uid, name)');
  must(w, 'uid-new', putPtr('uid-new', { docId: 'u-invited', org_id: ORG, role: 'SUPERVISOR', project_ids: ['proj'] }), 'step 2: write the pointer');
  assert.equal(w.canRead('uid-new', '/users_by_uid/uid-new', 0), true, 'the new person reads their pointer');

  const claim = (over: Record<string, any>, uid = 'uid-new') => ({ kind: 'update', path: '/users/u-invited', data: { ...INVITED, status: 'active', auth_uid: uid, name: 'New Hire', ...over } }) as Op;
  const fresh = newWorld();
  assert.equal(accepts(fresh, 'uid-new', claim({})), true, 'control');
  assert.equal(accepts(fresh, 'uid-new', claim({ name: INVITED.name })), true, 'the name unchanged is fine');
  assert.equal(accepts(fresh, 'uid-new', claim({ role: 'ADMIN' })), false, 'claiming and changing the role in the same write');
  assert.equal(accepts(fresh, 'uid-new', claim({ project_ids: ['proj', 'proj2'] })), false, 'claiming and adding a project');
  assert.equal(accepts(fresh, 'uid-new', claim({ org_id: OTHER })), false, 'claiming and moving organisation');
  assert.equal(accepts(fresh, 'uid-new', claim({ email: 'other@example.test' })), false, 'claiming and changing the email');
  assert.equal(accepts(fresh, 'uid-new', claim({ avatar_url: 'https://example.test/a.png' })), false, 'claiming with anything else changed');
  assert.equal(accepts(fresh, 'uid-new', claim({ status: 'invited' })), false, 'not becoming active');
  assert.equal(accepts(fresh, 'uid-new', claim({}, 'uid-someone-else')), false, 'linking the record to another account');
  // Somebody with another email cannot claim it, with or without an account of their own.
  fresh.account('uid-intruder', { email: 'intruder@example.test' });
  assert.equal(accepts(fresh, 'uid-intruder', claim({}, 'uid-intruder')), false, 'a different email');
  assert.equal(accepts(fresh, uidOf('WORKER'), claim({}, uidOf('WORKER'))), false, 'an existing worker of the organisation');
  // Claimed once, never again; a record that was switched off cannot be claimed.
  assert.equal(accepts(w, 'uid-new', { kind: 'update', path: '/users/u-invited', data: { ...activate, name: 'Renamed', status: 'active' } }), true, 'afterwards the person may still change their name');
  assert.equal(accepts(w, 'uid-new', { kind: 'update', path: '/users/u-invited', data: { ...activate, auth_uid: 'uid-someone-else' } }), false, 'claiming it a second time for another account');
  const off = newWorld();
  off.seed('/users/u-invited', { ...INVITED, status: 'inactive' });
  assert.equal(accepts(off, 'uid-new', claim({})), false, 'a record that was switched off');
  // A record already linked to this very account but awaiting approval cannot approve itself; an active record cannot be activated again.
  const pending = newWorld();
  pending.seed('/users/u-invited', { ...INVITED, status: 'pending_approval', auth_uid: 'uid-new' });
  assert.equal(accepts(pending, 'uid-new', claim({})), false, 'a linked record awaiting approval approving itself');
  const legacy = newWorld();
  legacy.seed('/users/u-invited', { ...INVITED, status: 'active' });
  assert.equal(accepts(legacy, 'uid-new', claim({})), false, 'an already-active record being activated again');
});

test('the pointer of an account activated before pointers existed is written from its record: unlinked or linked, by the owner only', () => {
  const w = newWorld();
  w.seed('/users/u-legacy', { id: 'u-legacy', org_id: ORG, email: 'legacy@example.test', name: 'Legacy', role: 'INSPECTOR', status: 'active', project_ids: ['proj'] });
  w.account('uid-legacy', { email: 'legacy@example.test' });
  const copy = { docId: 'u-legacy', org_id: ORG, role: 'INSPECTOR', project_ids: ['proj'] };
  assert.equal(accepts(w, 'uid-legacy', putPtr('uid-legacy', copy)), true, 'unlinked record, own email');
  assert.equal(accepts(w, 'uid-legacy', putPtr('uid-legacy', { ...copy, role: 'ADMIN' })), false, 'the same, forging the role');
  // Old pointers have no project_ids at all; filling them in is an exact copy of a record that has none.
  const w2 = newWorld();
  w2.seed('/users/u-legacy', { id: 'u-legacy', org_id: ORG, email: 'legacy@example.test', name: 'Legacy', role: 'INSPECTOR', status: 'active', auth_uid: 'uid-legacy' });
  w2.account('uid-legacy', { email: 'legacy@example.test' });
  w2.pointer('uid-legacy', { docId: 'u-legacy', org_id: ORG, role: 'INSPECTOR' });
  assert.equal(accepts(w2, 'uid-legacy', putPtr('uid-legacy', { docId: 'u-legacy', org_id: ORG, role: 'INSPECTOR', project_ids: [] })), true, 'a record with no projects, the backfill');
  assert.equal(accepts(w2, 'uid-legacy', putPtr('uid-legacy', { docId: 'u-legacy', org_id: ORG, role: 'INSPECTOR', project_ids: ['proj'] })), false, 'the backfill adding a project the record does not have');
});

// ─── the users ─────────────────────────────────────────────────────────────

test('an invite: only an administrator, into their own organisation, never already linked, and the ADMIN role only by a platform ADMIN', () => {
  const invite = (role: string, over: Record<string, any> = {}) => putUser('u-new-invite', { id: 'u-new-invite', org_id: ORG, email: 'newperson@example.test', name: 'N', role, status: 'invited', project_ids: ['proj'], ...over });
  for (const actor of ROLES) for (const target of ROLES) {
    const w = newWorld();
    assert.equal(accepts(w, uidOf(actor), invite(target)), isAdminRole(actor) && (target !== 'ADMIN' || actor === 'ADMIN'), `${actor} inviting a ${target}`);
  }
  const w = newWorld();
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), invite('WORKER')), true, 'control');
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), invite('WORKER', { auth_uid: 'uid-someone' })), false, 'an invite already linked to an account');
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), invite('WORKER', { status: 'active' })), false, 'a record created active');
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), putUser('u-no-status', { id: 'u-no-status', org_id: ORG, email: 'x@example.test', name: 'X', role: 'WORKER' })), false, 'a record with no status');
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), invite('WORKER', { org_id: OTHER })), false, 'an organisation administrator inviting into another organisation');
  assert.equal(accepts(w, uidOf('ADMIN'), invite('WORKER', { org_id: OTHER })), true, 'the platform ADMIN inviting into any organisation');
  assert.equal(accepts(w, 'uid-o2-ORG_ADMIN', invite('WORKER', { org_id: OTHER })), true, 'the administrator of org2 inviting into org2');
  assert.equal(accepts(w, null, invite('WORKER')), false, 'signed out');
});

test('a person edits their own profile and nothing that grants or identifies', () => {
  for (const role of NON_ADMIN) {
    const w = newWorld();
    const u = uidOf(role);
    const edit = (over: Record<string, any>): Op => ({ kind: 'update', path: `/users/${docOf(role)}`, data: rec(role, over) });
    for (const field of [{ name: 'New Name' }, { phone: '+000' }, { mobile: '1' }, { department: 'Site' }, { designation: 'Fitter' }, { company: 'Co' }, { avatar_url: 'https://example.test/a.png' }, { preferences: { language: 'ar' } }]) {
      assert.equal(accepts(w, u, edit(field)), true, `${role} editing ${Object.keys(field)[0]}`);
    }
    assert.equal(accepts(w, u, edit({})), true, `${role} saving the record unchanged (what the app does)`);
    assert.equal(accepts(w, u, edit({ last_seen: 'today' })), true, `${role} writing a field the app adds (unknown fields are profile)`);
    for (const forged of [{ role: 'ADMIN' }, { role: 'ORG_ADMIN' }, { role: 'HSE_MANAGER' }, { role: 'WORKER' }, { org_id: OTHER }, { email: 'other@example.test' }, { project_ids: ['proj', 'proj2'] }, { project_ids: [] },
      { auth_uid: 'uid-someone-else' }, { status: 'inactive' }, { status: 'invited' }, { id: 'u-other' }]) {
      if ('role' in forged && forged.role === role) continue; // naming the role they already have changes nothing
      assert.equal(accepts(w, u, edit(forged)), false, `${role} changing ${JSON.stringify(forged)} on their own record`);
    }
    const removed = { ...rec(role) } as Record<string, any>;
    delete removed.auth_uid;
    assert.equal(accepts(w, u, { kind: 'update', path: `/users/${docOf(role)}`, data: removed }), false, `${role} unlinking their own record`);
    // And not somebody else's, even a colleague with the same role.
    assert.equal(accepts(w, u, { kind: 'update', path: `/users/${docOf('WORKER')}`, data: rec('WORKER', { name: 'Hacked' }) }), role === 'WORKER', `${role} editing the worker's record`);
    assert.equal(accepts(w, u, delUser(docOf('WORKER'))), false, `${role} deleting the worker's record`);
  }
});

test('an administrator changes records of their organisation; the ADMIN role, and a record that has it, only by a platform ADMIN', () => {
  for (const actor of ROLES) for (const from of ROLES) for (const to of ROLES) {
    const w = newWorld();
    w.seed('/users/u-target', rec(from, { id: 'u-target', email: 'target@example.test', auth_uid: 'uid-target' }));
    const op: Op = { kind: 'update', path: '/users/u-target', data: rec(to, { id: 'u-target', email: 'target@example.test', auth_uid: 'uid-target' }) };
    assert.equal(accepts(w, uidOf(actor), op), isAdminRole(actor) && (actor === 'ADMIN' || (from !== 'ADMIN' && to !== 'ADMIN')), `${actor} changing a ${from} record to ${to}`);
  }
  const w = newWorld();
  w.seed('/users/u-target', rec('WORKER', { id: 'u-target', email: 'target@example.test', auth_uid: 'uid-target' }));
  const edit = (over: Record<string, any>): Op => ({ kind: 'update', path: '/users/u-target', data: rec('WORKER', { id: 'u-target', email: 'target@example.test', auth_uid: 'uid-target', ...over }) });
  for (const admin of ['ORG_ADMIN', 'ADMIN']) {
    assert.equal(accepts(w, uidOf(admin), edit({ project_ids: ['proj', 'proj2'] })), true, `${admin} assigning a project`);
    assert.equal(accepts(w, uidOf(admin), edit({ status: 'inactive' })), true, `${admin} switching a person off`);
    assert.equal(accepts(w, uidOf(admin), edit({ email: 'corrected@example.test' })), true, `${admin} correcting an email`);
    assert.equal(accepts(w, uidOf(admin), edit({ auth_uid: 'uid-someone-else' })), false, `${admin} linking the record to a different account`);
    assert.equal(accepts(w, uidOf(admin), edit({ org_id: OTHER })), false, `${admin} moving the record to another organisation`);
  }
  const o2 = newWorld();
  o2.seed('/users/u-o2-WORKER', rec('WORKER', { id: 'u-o2-WORKER', org_id: OTHER, email: 'o2-worker@example.test', auth_uid: 'uid-o2-WORKER' }));
  const editO2: Op = { kind: 'update', path: '/users/u-o2-WORKER', data: rec('WORKER', { id: 'u-o2-WORKER', org_id: OTHER, email: 'o2-worker@example.test', auth_uid: 'uid-o2-WORKER', name: 'Edited' }) };
  assert.equal(accepts(o2, uidOf('ORG_ADMIN'), editO2), false, 'an administrator of org1 editing an org2 record');
  assert.equal(accepts(o2, uidOf('ADMIN'), editO2), true, 'the platform ADMIN does');
  assert.equal(accepts(o2, 'uid-o2-ORG_ADMIN', editO2), true, 'the administrator of org2 does');
});

test('removing a record: administrators of the organisation; an ADMIN\'s record only by a platform ADMIN', () => {
  for (const actor of ROLES) for (const target of ROLES) {
    const w = newWorld();
    w.seed('/users/u-victim', rec(target, { id: 'u-victim', email: 'victim@example.test', auth_uid: 'uid-victim' }));
    assert.equal(accepts(w, uidOf(actor), delUser('u-victim')), isAdminRole(actor) && (actor === 'ADMIN' || target !== 'ADMIN'), `${actor} removing a ${target}`);
  }
  const w = newWorld();
  assert.equal(accepts(w, uidOf('ORG_ADMIN'), delUser('u-o2-WORKER')), false, 'an administrator of org1 removing an org2 record');
  assert.equal(accepts(w, uidOf('ADMIN'), delUser('u-o2-WORKER')), true, 'the platform ADMIN does');
  assert.equal(accepts(w, null, delUser(docOf('WORKER'))), false, 'signed out');
});

// ─── the organisations ─────────────────────────────────────────────────────

test('organisations: created by an administrator; changed and removed by an administrator of that organisation or the platform ADMIN', () => {
  for (const actor of ROLES) {
    const w = newWorld();
    assert.equal(accepts(w, uidOf(actor), putOrg('org_new', { id: 'org_new', name: 'New', status: 'active' })), isAdminRole(actor), `${actor} creating an organisation`);
    assert.equal(accepts(w, uidOf(actor), putOrg(ORG, { id: ORG, name: 'Renamed', status: 'active' })), isAdminRole(actor), `${actor} changing their organisation`);
    assert.equal(accepts(w, uidOf(actor), delOrg(ORG)), isAdminRole(actor), `${actor} removing their organisation`);
    assert.equal(accepts(w, uidOf(actor), putOrg(OTHER, { id: OTHER, name: 'Renamed', status: 'active' })), actor === 'ADMIN', `${actor} changing another organisation`);
  }
  const w = newWorld();
  assert.equal(accepts(w, 'uid-o2-ORG_ADMIN', putOrg(OTHER, { id: OTHER, name: 'Renamed', status: 'active' })), true, 'the administrator of org2 changing org2');
  assert.equal(accepts(w, 'uid-o2-ORG_ADMIN', putOrg(ORG, { id: ORG, name: 'Renamed', status: 'active' })), false, 'the administrator of org2 changing org1');
  assert.equal(accepts(w, null, putOrg('org_new', { id: 'org_new' })), false, 'signed out');
  assert.equal(accepts(w, 'uid-new', putOrg('org_new', { id: 'org_new' })), false, 'a signed-in account with no pointer yet');
});

// ─── the whole picture ─────────────────────────────────────────────────────

test('escalation: every way a person might try to become a platform ADMIN, from a worker up to an organisation administrator, is refused', () => {
  for (const who of ROLES.filter(r => r !== 'ADMIN')) {
    const w = newWorld();
    const u = uidOf(who);
    const friend = { id: 'u-friend', org_id: ORG, email: 'friend@example.test', name: 'F', status: 'invited', project_ids: ['proj'] };
    const attempts: Array<[string, Op]> = [
      ['write ADMIN into my own pointer', putPtr(u, ptr(who, { role: 'ADMIN' }))],
      ['write ADMIN into my own record', { kind: 'update', path: `/users/${docOf(who)}`, data: rec(who, { role: 'ADMIN' }) }],
      ['invite a second account as ADMIN', putUser('u-friend', { ...friend, role: 'ADMIN' })],
      ['invite an account already linked to my own', putUser('u-friend', { ...friend, role: 'WORKER', auth_uid: u })],
      ['demote the platform ADMIN\'s record', { kind: 'update', path: `/users/${docOf('ADMIN')}`, data: rec('ADMIN', { role: 'WORKER' }) }],
      ['link the platform ADMIN\'s record to my account', { kind: 'update', path: `/users/${docOf('ADMIN')}`, data: rec('ADMIN', { auth_uid: u }) }],
      ['delete the platform ADMIN\'s record', delUser(docOf('ADMIN'))],
      ['delete the platform ADMIN\'s pointer', delPtr(uidOf('ADMIN'))],
      ['rewrite the platform ADMIN\'s pointer', putPtr(uidOf('ADMIN'), ptr('ADMIN', { project_ids: [] }))],
      ['point my pointer at the platform ADMIN\'s record', putPtr(u, ptr('ADMIN'))],
      ['create an organisation and make myself its administrator', putOrg('org_mine', { id: 'org_mine', name: 'Mine', status: 'active' })],
    ];
    for (const [what, op] of attempts) {
      if (what.startsWith('create an organisation') && isAdminRole(who)) continue; // administrators may create one; it gives nobody a role
      assert.equal(accepts(w, u, op), false, `${who}: ${what}`);
    }
  }
  // The platform ADMIN can do the legitimate versions.
  const w = newWorld();
  assert.equal(accepts(w, uidOf('ADMIN'), putUser('u-friend', { id: 'u-friend', org_id: ORG, email: 'friend@example.test', name: 'F', role: 'ADMIN', status: 'invited' })), true, 'the platform ADMIN inviting another platform ADMIN');
});

test('the honest life of an account: invite, claim, promote, remove, each as the app does it', () => {
  const w = newWorld();
  const admin = uidOf('ORG_ADMIN');
  const invite = { id: 'u-hire', org_id: ORG, email: 'hire@example.test', name: 'Hire', role: 'WORKER', status: 'invited', project_ids: ['proj'] };
  must(w, admin, putUser('u-hire', invite), 'the administrator invites a worker');
  w.account('uid-hire', { email: 'hire@example.test' });
  must(w, 'uid-hire', { kind: 'update', path: '/users/u-hire', data: { ...invite, status: 'active', auth_uid: 'uid-hire', name: 'Hire' } }, 'the worker claims the invite');
  must(w, 'uid-hire', putPtr('uid-hire', { docId: 'u-hire', org_id: ORG, role: 'WORKER', project_ids: ['proj'] }), 'the worker writes the pointer');
  const active = { ...invite, status: 'active', auth_uid: 'uid-hire' };
  must(w, 'uid-hire', { kind: 'update', path: '/users/u-hire', data: { ...active, phone: '+000', preferences: { language: 'en' } } }, 'the worker saves their profile');
  assert.equal(accepts(w, 'uid-hire', { kind: 'update', path: '/users/u-hire', data: { ...active, role: 'HSE_MANAGER' } }), false, 'the worker promoting themselves');
  must(w, admin, { kind: 'update', path: '/users/u-hire', data: { ...active, role: 'HSE_MANAGER', project_ids: ['proj', 'proj2'] } }, 'the administrator promotes them and adds a project (the record first)');
  const r = w.commit(admin, [putPtr('uid-hire', { docId: 'u-hire', org_id: ORG, role: 'HSE_MANAGER', project_ids: ['proj', 'proj2'] })], 0);
  assert.ok(r.ok === true, `the administrator rewrites the pointer: ${r.ok === false ? r.why : ''}`);
  assert.ok(w.lastStats.accessCalls <= 10, `a pointer rewrite by an administrator uses ${w.lastStats.accessCalls} document lookups; a request may use 10`);
  assert.equal(w.docs['/users_by_uid/uid-hire'].role, 'HSE_MANAGER', 'the promotion has taken effect');
  must(w, admin, delUser('u-hire'), 'the administrator removes the person (the record)');
  must(w, admin, delPtr('uid-hire'), 'the administrator removes the person (the pointer)');
  assert.equal(w.docs['/users_by_uid/uid-hire'], undefined, 'the removed person has no pointer left');
  assert.equal(accepts(w, 'uid-hire', putPtr('uid-hire', { docId: 'u-hire', org_id: ORG, role: 'HSE_MANAGER', project_ids: ['proj', 'proj2'] })), false, 'and cannot write one back: the record is gone');
});

test('the screens offer exactly what the database accepts: canGrantRole and canManageUserRecord agree with the rules for every pair of roles', () => {
  for (const actor of ROLES) for (const target of ROLES) {
    const w = newWorld();
    const invite = accepts(w, uidOf(actor), putUser('u-agree', { id: 'u-agree', org_id: ORG, email: 'agree@example.test', name: 'A', role: target, status: 'invited' }));
    assert.equal(canGrantRole(actor, target), invite, `${actor} inviting a ${target}: the screen and the database disagree`);
    w.seed('/users/u-victim', rec(target, { id: 'u-victim', email: 'victim@example.test', auth_uid: 'uid-victim' }));
    assert.equal(canManageUserRecord(actor, target), accepts(w, uidOf(actor), delUser('u-victim')), `${actor} removing a ${target}: the screen and the database disagree`);
  }
  assert.equal(canGrantRole(null, 'WORKER'), false, 'no role');
  assert.equal(canGrantRole(undefined, 'WORKER'), false, 'no role (undefined)');
});

test('a hand-made invite for the first administrator of an empty test project (docs/DEV_TEST.md) can be activated', () => {
  const w = newWorld();
  const invite = { email: 'admin@dev.test', org_id: 'org_dev', role: 'ADMIN', status: 'invited' };
  w.account('uid-dev', { email: invite.email });
  w.seed('/users/dev_admin', { ...invite });
  // The two writes the sign-up screen makes.
  must(w, 'uid-dev', putUser('dev_admin', { ...invite, status: 'active', auth_uid: 'uid-dev', name: 'Dev Admin' }), 'activate');
  must(w, 'uid-dev', putPtr('uid-dev', { docId: 'dev_admin', org_id: 'org_dev', role: 'ADMIN', project_ids: [] }), 'pointer');
});
