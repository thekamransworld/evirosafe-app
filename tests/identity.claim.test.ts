// Claiming an invite as the app does it (src/services/accountService.ts), judged by the identity rules: only an account whose
// address is VERIFIED gets anything, and nobody who signed up before verification existed is held up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { World } from './helpers/rulesSim';
import { rules } from './helpers/ptwFixtures';
import { FUNCS, MATCHES } from './helpers/identityRules';
import { fake } from './helpers/fakeFirestore';
import { authCalls } from './helpers/fakeAuth';
import { claimInvite, gateText, resolveLink, startActivation } from '../src/services/accountService';

const INVITED = { id: 'u-invited', org_id: 'org1', email: 'invited@example.test', name: 'New Hire', role: 'SUPERVISOR', status: 'invited', project_ids: ['proj'] };

function open(): World {
  const w = new World(FUNCS, [...rules.matches, ...MATCHES]);
  w.seed('/users/u-invited', { ...INVITED });
  w.seed('/organizations/org1', { id: 'org1', name: 'One', status: 'active' });
  fake.world = w;
  fake.serverNow = 0;
  return w;
}
function signedIn(w: World, uid: string, email: string, verified: boolean) { w.account(uid, { email, email_verified: verified }); fake.uid = uid; }
const user = (over: Record<string, unknown> = {}) => ({ uid: 'uid-1', email: 'invited@example.test', emailVerified: true, displayName: 'Hire', ...over });

test('a verified invitee claims the invite: the record becomes theirs and the pointer is written', async () => {
  const w = open();
  signedIn(w, 'uid-1', 'invited@example.test', true);
  assert.deepEqual(await claimInvite(user({ email: ' Invited@Example.test' })), { state: 'linked' });
  const rec = w.docs['/users/u-invited'] as any;
  assert.deepEqual([rec.status, rec.auth_uid, rec.name, rec.role], ['active', 'uid-1', 'Hire', 'SUPERVISOR']);
  assert.deepEqual(w.docs['/users_by_uid/uid-1'], { docId: 'u-invited', org_id: 'org1', role: 'SUPERVISOR', project_ids: ['proj'] });
});

test('an unverified address gets nothing, whatever the screen claims: the database says no', async () => {
  const w = open();
  signedIn(w, 'uid-1', 'invited@example.test', false);
  const before = JSON.stringify(w.docs);
  assert.deepEqual(await claimInvite(user({ emailVerified: false })), { state: 'verify' }, 'the app does not even try');
  const lied = await claimInvite(user({ emailVerified: true })); // the account's token still says unverified
  assert.equal(lied.state, 'unavailable');
  assert.equal(JSON.stringify(w.docs), before, 'nothing was written');
});

test('no invitation, an invitation that belongs to another account, a switched-off record: no link, with a reason', async () => {
  const w = open();
  w.seed('/users/u-taken', { ...INVITED, id: 'u-taken', email: 'taken@example.test', auth_uid: 'uid-other', status: 'active' });
  w.seed('/users/u-off', { ...INVITED, id: 'u-off', email: 'off@example.test', status: 'inactive' });
  w.seed('/users/u-noorg', { id: 'u-noorg', email: 'noorg@example.test', name: 'N', role: 'WORKER', status: 'invited' });
  for (const [email, reason] of [['nobody@example.test', ''], ['taken@example.test', 'belongs to another'], ['off@example.test', 'switched off'], ['noorg@example.test', 'no organisation']] as const) {
    signedIn(w, 'uid-1', email, true);
    const r = await claimInvite(user({ email }));
    assert.equal(r.state, 'not-invited', email);
    assert.match(r.reason ?? '', new RegExp(reason), email);
  }
  assert.equal((w.docs['/users/u-taken'] as any).auth_uid, 'uid-other', 'untouched');
});

test('an old active record that was never linked gets only its pointer, once the address is verified', async () => {
  const w = open();
  w.seed('/users/u-old', { id: 'u-old', org_id: 'org1', email: 'old@example.test', name: 'Old', role: 'INSPECTOR', status: 'active', project_ids: [] });
  signedIn(w, 'uid-old', 'old@example.test', true);
  assert.deepEqual(await claimInvite(user({ uid: 'uid-old', email: 'old@example.test' })), { state: 'linked' });
  assert.equal((w.docs['/users/u-old'] as any).auth_uid, undefined, 'the record is left as it was');
  assert.deepEqual(w.docs['/users_by_uid/uid-old'], { docId: 'u-old', org_id: 'org1', role: 'INSPECTOR', project_ids: [] });
});

test('where an account stands: a pointer means linked (verified or not), otherwise verify first, then claim', async () => {
  const w = open();
  w.pointer('uid-2', { docId: 'u-2', org_id: 'org1', role: 'WORKER', project_ids: [] } as any);
  signedIn(w, 'uid-2', 'two@example.test', false);
  assert.deepEqual(await resolveLink(user({ uid: 'uid-2', email: 'two@example.test', emailVerified: false })), { state: 'linked' }, 'a person from before verification existed');
  w.seed('/users/u-3', { id: 'u-3', org_id: 'org1', email: 'three@example.test', name: 'Three', role: 'WORKER', status: 'active', auth_uid: 'uid-3', project_ids: [] });
  signedIn(w, 'uid-3', 'three@example.test', false);
  assert.deepEqual(await resolveLink(user({ uid: 'uid-3', email: 'three@example.test', emailVerified: false })), { state: 'linked' }, 'a record names the account, no pointer yet');
  signedIn(w, 'uid-1', 'invited@example.test', false);
  assert.deepEqual(await resolveLink(user({ emailVerified: false })), { state: 'verify' });
  signedIn(w, 'uid-1', 'invited@example.test', true);
  assert.deepEqual(await resolveLink(user()), { state: 'linked' });
  assert.ok(w.docs['/users_by_uid/uid-1']);
});

test('activation creates the account and sends the mail, and writes nothing to the database', async () => {
  const w = open();
  const before = JSON.stringify(w.docs);
  authCalls.length = 0;
  await startActivation('  New@Example.test ', 'secret1', 'New Hire');
  assert.deepEqual(authCalls, ['create:new@example.test', 'name:New Hire', 'mail']);
  assert.equal(JSON.stringify(w.docs), before);
});

test('what the person is told at each stage', () => {
  assert.match(gateText('verify', 'a@example.test').body, /a@example\.test/);
  assert.match(gateText('not-invited', 'a@example.test').body, /has not been invited/);
  assert.equal(gateText('not-invited', 'a@example.test', 'Switched off.').body, 'Switched off.');
  assert.match(gateText('unavailable', 'a@example.test', 'Offline.').body, /Offline\. Press try again/);
  assert.equal(gateText('checking', '').title, 'Checking your account');
});
