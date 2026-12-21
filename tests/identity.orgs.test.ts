// The "Managing" switch (a platform ADMIN working inside another organisation) and who may add organisations: pure logic and source checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { ADMIN_ORG_KEY, chooseAdminOrg, forgetAdminOrgId, readAdminOrgId, rememberAdminOrgId, workingOrgId, type OrgChoiceStore } from '../src/lib/adminOrgSwitch';
import { canCreateOrganization } from '../src/lib/identity';

const memory = (initial: Record<string, string> = {}): OrgChoiceStore & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, getItem: k => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: k => { delete data[k]; } };
};
const refusing: OrgChoiceStore = {
  getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); },
};

test('chooseAdminOrg: the remembered organisation while it exists; their own once it is gone, and then the choice is stale', () => {
  assert.deepEqual(chooseAdminOrg({ remembered: 'org2', ownOrgId: 'org1', knownOrgIds: ['org1', 'org2'] }), { orgId: 'org2', forget: false });
  assert.deepEqual(chooseAdminOrg({ remembered: 'org_gone', ownOrgId: 'org1', knownOrgIds: ['org1', 'org2'] }), { orgId: 'org1', forget: true });
  assert.deepEqual(chooseAdminOrg({ remembered: null, ownOrgId: 'org1', knownOrgIds: ['org1', 'org2'] }), { orgId: 'org1', forget: false });
  assert.deepEqual(chooseAdminOrg({ remembered: 'org1', ownOrgId: 'org1', knownOrgIds: ['org1'] }), { orgId: 'org1', forget: false });
  assert.deepEqual(chooseAdminOrg({ remembered: 'org_gone', ownOrgId: 'org1', knownOrgIds: [] }), { orgId: 'org1', forget: true });
});

test('the stored choice: remembered, read back and forgotten; blank, missing or refusing storage means no choice', () => {
  const s = memory();
  assert.equal(readAdminOrgId(s), null);
  rememberAdminOrgId('org2', s);
  assert.equal(s.data[ADMIN_ORG_KEY], 'org2');
  assert.equal(readAdminOrgId(s), 'org2');
  forgetAdminOrgId(s);
  assert.equal(readAdminOrgId(s), null);
  assert.equal(readAdminOrgId(memory({ [ADMIN_ORG_KEY]: '   ' })), null, 'blank');
  assert.equal(readAdminOrgId(null), null, 'no storage');
  assert.equal(readAdminOrgId(refusing), null, 'storage that throws');
  assert.doesNotThrow(() => { rememberAdminOrgId('org2', refusing); forgetAdminOrgId(refusing); rememberAdminOrgId('org2', null); forgetAdminOrgId(null); });
});

test('workingOrgId: only the platform ADMIN works in another organisation', async () => {
  for (const role of ['ORG_ADMIN', 'HSE_MANAGER', 'WORKER', 'CLIENT_VIEWER', null]) {
    let asked = 0;
    const s = memory({ [ADMIN_ORG_KEY]: 'org2' });
    const id = await workingOrgId({ role, ownOrgId: 'org1', orgExists: async () => { asked++; return true; }, store: s });
    assert.equal(id, 'org1', `${role} stays in their own organisation`);
    assert.equal(asked, 0, `${role}: nothing to check`);
    assert.equal(s.data[ADMIN_ORG_KEY], 'org2', `${role}: the stored value is not theirs to drop`);
  }
});

test('workingOrgId: a choice that still exists is used and kept; none, or their own, needs no check', async () => {
  let asked = 0;
  const exists = async () => { asked++; return true; };
  const s = memory({ [ADMIN_ORG_KEY]: 'org2' });
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: exists, store: s }), 'org2');
  assert.equal(s.data[ADMIN_ORG_KEY], 'org2');
  assert.equal(asked, 1);
  asked = 0;
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: exists, store: memory() }), 'org1');
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: exists, store: memory({ [ADMIN_ORG_KEY]: 'org1' }) }), 'org1');
  assert.equal(asked, 0);
});

test('workingOrgId: a choice that no longer exists is dropped and their own organisation is used, so no list comes back silently empty', async () => {
  const s = memory({ [ADMIN_ORG_KEY]: 'org_deleted' });
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: async id => id !== 'org_deleted', store: s }), 'org1');
  assert.equal(s.data[ADMIN_ORG_KEY], undefined, 'the stale choice is gone from storage');
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: async () => false, store: refusing }), 'org1', 'storage that refuses the removal still gives their own organisation');
});

test('workingOrgId: when the check itself fails (offline) the choice is kept, not guessed gone; with no storage their own organisation', async () => {
  const real = console.error;
  console.error = () => {};
  try {
    const s = memory({ [ADMIN_ORG_KEY]: 'org2' });
    assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: async () => { throw new Error('offline'); }, store: s }), 'org2');
    assert.equal(s.data[ADMIN_ORG_KEY], 'org2');
  } finally { console.error = real; }
  assert.equal(await workingOrgId({ role: 'ADMIN', ownOrgId: 'org1', orgExists: async () => true, store: null }), 'org1');
});

test('canCreateOrganization: the platform ADMIN only', () => {
  for (const r of ['ADMIN']) assert.equal(canCreateOrganization(r), true);
  for (const r of ['ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CLIENT_VIEWER', 'CUSTOM_SITE_LEAD', '', null, undefined]) assert.equal(canCreateOrganization(r as any), false, String(r));
});

// ─── source checks ─────────────────────────────────────────────────────────

const ROOT = process.cwd();
const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? sourceFiles(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
});
const rel = (p: string) => p.slice(ROOT.length + 1).split(sep).join('/');

test('the storage key of the switch is spelled in one file only, so no screen can read a stale choice around the check', () => {
  const stray = sourceFiles(join(ROOT, 'src')).map(rel).filter(r => r !== 'src/lib/adminOrgSwitch.ts' && readFileSync(join(ROOT, r), 'utf8').includes(ADMIN_ORG_KEY));
  assert.deepEqual(stray, [], `use readAdminOrgId / rememberAdminOrgId (lib/adminOrgSwitch.ts) instead of the raw key in: ${stray.join(', ')}`);
});

test('the Organizations screen gates Add Organization on canCreateOrganization, not on a role list that includes ORG_ADMIN', () => {
  const src = readFileSync(join(ROOT, 'src/components/Organizations.tsx'), 'utf8');
  assert.match(src, /const canManage = canCreateOrganization\(/);
  assert.ok(!/canManage\s*=[^;]*ORG_ADMIN/.test(src), 'canManage lists ORG_ADMIN again');
});
