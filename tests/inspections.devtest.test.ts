// The test project (docs/DEV_TEST.md): the checks that keep it off the real project, its rules, and its demo checklists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// @ts-ignore (plain .mjs, no types)
import { DEV_FIREBASE, checkDevEnv, devRules } from '../scripts/devtest-lib.mjs';
import { checklistTemplates } from '../src/data';
import { validateNewInspection } from '../src/lib/inspections/engine';
import { buildCreateContent } from '../src/lib/inspections/ui';
import { inspRules } from './helpers/inspectionFixtures';
import { GO_LIVE } from '../src/lib/inspections/model';

const GOOD = ['API_KEY=k', 'AUTH_DOMAIN=evirosafe-test.firebaseapp.com', 'PROJECT_ID=evirosafe-test', 'STORAGE_BUCKET=evirosafe-test.appspot.com',
  'MESSAGING_SENDER_ID=1', 'APP_ID=1:1:web:1'].map(l => `VITE_FIREBASE_${l}`).join('\n');
const change = (key: string, value: string) => GOOD.replace(new RegExp(`VITE_FIREBASE_${key}=.*`), `VITE_FIREBASE_${key}=${value}`);

test('dev:test and dev:rules refuse an incomplete file and the real project', () => {
  assert.equal(checkDevEnv(GOOD), 'evirosafe-test');
  assert.equal(checkDevEnv(`\uFEFF${GOOD.replace(/\n/g, '\r\n')}`), 'evirosafe-test', 'as Notepad may save it');
  assert.equal(checkDevEnv(change('PROJECT_ID', 'evirosafe-auth-test')), 'evirosafe-auth-test');
  assert.throws(() => checkDevEnv(''), /API_KEY/);
  assert.throws(() => checkDevEnv(change('APP_ID', '')), /APP_ID/);
  assert.throws(() => checkDevEnv(change('PROJECT_ID', 'evirosafe-auth')), /REAL project/);
  assert.throws(() => checkDevEnv(change('AUTH_DOMAIN', 'evirosafe-auth.firebaseapp.com')), /REAL project/);
  assert.throws(() => checkDevEnv(change('STORAGE_BUCKET', 'evirosafe-auth.appspot.com')), /REAL project/);
  assert.throws(() => checkDevEnv(change('PROJECT_ID', 'x;del')), /not a project ID/);
});

test('the test rules are the real rules with the go-live inspections section in place of the interim lock', () => {
  const real = readFileSync('firestore.rules', 'utf8').replace(/\r\n/g, '\n');
  const out: string = devRules(real, inspRules.text);
  if (GO_LIVE) { assert.equal(out, real, 'after go-live the real file already has the section'); return; }
  assert.equal(out.match(/match \/inspections\/\{/g)?.length, 1);
  const [head, tail] = out.split(inspRules.text);
  assert.ok(real.startsWith(head) && real.endsWith(tail.slice(1)), 'nothing else differs');
  assert.ok(head.length + tail.length > real.length - 2000, 'only the interim block was taken out');
  for (const k of ['ins_', 'aud_', 'chk_']) assert.ok(real.includes(`counterId == '${k}'`), `${k} counter is in the real rules`);
});

test('every built-in demo checklist can start a record, so an empty test project needs no setup for it', () => {
  assert.ok(checklistTemplates.length > 0);
  const people = { adm: { role: 'ADMIN', org_id: 'org_dev', status: 'active' } };
  for (const t of checklistTemplates as any[]) {
    const made = buildCreateContent({ kind: 'inspection', title: 'Walk', projectId: 'proj_1', templateId: t.id, dueDate: '2026-12-31', conductorId: 'adm', location: '', scope: '' } as never, t, 'en');
    const r: any = validateNewInspection(made as never, 'in_progress', { id: 'adm', role: 'ADMIN', org_id: 'org_dev' } as never, { people } as never);
    assert.ok(r.ok === true, `${t.id}: ${(r.problems ?? []).join(' ')}`);
  }
});

test('the test project gets the same Firestore files as the real one, indexes included', () => {
  assert.deepEqual(DEV_FIREBASE.firestore, JSON.parse(readFileSync('firebase.json', 'utf8')).firestore);
  assert.ok(JSON.parse(readFileSync('firestore.indexes.json', 'utf8')).indexes.length > 0);
});
