// Conducting a record in a simulated page: taps, typing, Submit, photos, closing and offline. The real panel, controller
// and service run against the in-memory database. Layout and real phones are NOT covered.
import { page } from './helpers/domSetup';
import * as React from 'react';
import { useState } from 'react';
import * as TestUtils from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { fake } from './helpers/fakeFirestore';
import { PEOPLE, T0, actorOf, content, newInspWorld } from './helpers/inspectionFixtures';
import { createInspection } from '../src/services/inspectionsService';
import { useInspectionsController } from '../src/hooks/useInspectionsController';
import { InspectionsContext } from '../src/components/inspections/InspectionsContext';
import { InspectionDetailModal } from '../src/components/inspections/InspectionDetailModal';

const act: (f: () => unknown) => Promise<void> = (React as any).act ?? (TestUtils as any).act;
const realNow = Date.now;
Date.now = () => T0;
after(() => { Date.now = realNow; page.close(); });

const actor = actorOf(PEOPLE.conductor);
const users: any[] = Object.values(PEOPLE).map(p => ({ id: p.id, name: p.name, org_id: p.org, role: p.role, status: 'active', project_ids: p.projects }));
const toast = { success: () => {}, error: () => {} };
let refresh = () => {};
// A screen left open by a failed test has a running clock that would keep the test run from ending.
const openScreens = new Set<() => Promise<void>>();
afterEach(async () => { for (const close of [...openScreens]) await close(); });

/** Stands in for the live list: the fake database does not push changes, so `refresh` hands over a new copy. */
function Screen({ id }: { id: string }) {
  const [list, setList] = useState<any[]>([]);
  refresh = () => setList(Object.entries(fake.world.docs).filter(([k]) => k.startsWith('/inspections/')).map(([k, v]) => ({ ...(v as object), id: k.split('/').pop() })));
  const ctl = useInspectionsController({ actor, orgId: 'org1', projectIds: null, identityReady: true, inspectionList: list, setInspectionList: setList, usersList: users as never, toast });
  const value: any = { actor, ready: true, records: list, legacy: [], upgradedLegacy: 0, users, projects: [], templates: [], language: 'en', create: ctl.handleCreateRecord, step: ctl.handleRecordStep, save: ctl.handleSaveRecord, durable: true };
  return <InspectionsContext.Provider value={value}><InspectionDetailModal id={id} onClose={() => {}} /></InspectionsContext.Provider>;
}

const q = (s: string) => document.querySelector(s) as any;
const tid = (t: string) => q(`[data-testid="${t}"]`);
const wait = (ms = 15) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const settle = async () => { await wait(); await act(async () => { refresh(); }); await wait(); };
const fire = async (el: any, event: any) => { await act(async () => { el.dispatchEvent(event); }); };
const click = async (el: any) => { assert.ok(el, 'something to tap'); await fire(el, new page.MouseEvent('click', { bubbles: true })); await settle(); };
async function type(el: any, value: string) {
  assert.ok(el, 'something to type in');
  const proto = el.tagName === 'TEXTAREA' ? page.HTMLTextAreaElement : el.tagName === 'SELECT' ? page.HTMLSelectElement : page.HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value);
  await fire(el, new page.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
const blur = async (el: any) => { await fire(el, new page.FocusEvent('focusout', { bubbles: true })); await settle(); };

async function open() {
  fake.world = newInspWorld(); fake.uid = PEOPLE.conductor.uid; fake.serverNow = T0; fake.unsent = null; fake.notifications = [];
  const made: any = await createInspection({ actor, orgId: 'org1', content: content(), status: 'in_progress', orgUsers: users });
  assert.ok(made.ok, made.reason);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<React.StrictMode><Screen id={made.inspection.id} /></React.StrictMode>); });
  await settle();
  const close = async () => {
    if (!openScreens.delete(close)) return;
    await act(async () => { root.unmount(); });
    host.remove();
  };
  openScreens.add(close);
  return { doc: () => fake.world.docs[`/inspections/${made.inspection.id}`] as any, close };
}

async function fillFinding(id: string) {
  const at = (s: string) => q(`[data-testid="finding-${id}"] ${s}`);
  await type(at('textarea'), 'Rail missing at the stair'); await blur(at('textarea'));
  await click(tid(`risk-${id}-High`));
  await type(at('select'), PEOPLE.reviewer.id); await settle();
  await type(at('input[type="date"]'), '2026-12-01'); await blur(at('input[type="date"]'));
}

test('a tap is written at once and typed text after a pause; a double tap keeps the answer and a change back is stored', async () => {
  const r = await open();
  await click(tid('answer-i1-pass'));
  assert.equal(r.doc().answers.i1.value, 'pass');
  await click(tid('answer-i2-fail'));
  assert.equal(r.doc().findings.length, 1);
  const area = () => q('[data-testid="item-i2"] textarea');
  await type(area(), 'Rail missing');
  await settle();
  assert.equal(r.doc().findings[0].description, '', 'still waiting for the pause');
  assert.equal(area().value, 'Rail missing');
  await wait(700); await settle();
  assert.equal(r.doc().findings[0].description, 'Rail missing');
  await click(tid('answer-i1-pass'));
  assert.equal(r.doc().answers.i1.value, 'pass');
  await click(tid('answer-i1-na'));
  await click(tid('answer-i1-pass'));
  assert.equal(r.doc().answers.i1.value, 'pass');
  await r.close();
});

test('submit sends text that was still waiting, and the finding becomes an action', async () => {
  const r = await open();
  await click(tid('answer-i1-pass'));
  await click(tid('answer-i2-fail'));
  await fillFinding(r.doc().findings[0].id);
  await click(tid('answer-i3-pass'));
  await type(q('[data-testid="item-i1"] input'), 'checked twice');
  assert.ok(!r.doc().answers.i1.note, 'not written yet');
  await click(tid('step-submit'));
  for (let i = 0; i < 8 && r.doc().status !== 'submitted'; i++) await settle();
  assert.equal(r.doc().status, 'submitted');
  assert.equal(r.doc().answers.i1.note, 'checked twice');
  assert.ok(r.doc().findings[0].action_id);
  await settle();
  assert.ok(!tid('conduct') && !!tid('items'), 'the read-only view takes over');
  await r.close();
});

test('photos: attached when uploaded, nothing on failure, a step waits, and a late one after closing changes nothing', async () => {
  const quiet = { log: console.log, error: console.error };
  const realFetch = globalThis.fetch;
  console.log = () => {}; console.error = () => {};
  try {
    const r = await open();
    await click(tid('add-general'));
    const id = r.doc().findings[0].id;
    for (const it of ['i1', 'i2', 'i3']) await click(tid(`answer-${it}-pass`));
    await fillFinding(id);
    const pick = async () => {
      const input = tid(`photo-${id}`);
      Object.defineProperty(input, 'files', { value: [new page.File(['x'], 'p.jpg', { type: 'image/jpeg' })], configurable: true });
      await fire(input, new page.Event('change', { bubbles: true }));
      await settle(); await settle();
    };
    const answerWith = (ok: boolean, body: unknown) => ({ ok, statusText: 'Bad', json: async () => body });
    globalThis.fetch = (async () => answerWith(true, { secure_url: 'https://res.example.test/p.jpg' })) as never;
    await pick();
    assert.equal(r.doc().findings[0].evidence[0].url, 'https://res.example.test/p.jpg');
    globalThis.fetch = (async () => answerWith(false, { error: { message: 'File size too large' } })) as never;
    await pick();
    assert.equal(r.doc().findings[0].evidence.length, 1);
    assert.match(q('[role="alert"]').textContent, /nothing was attached.*too large/);

    let release!: () => void;
    const slow = () => { globalThis.fetch = (() => new Promise(res => { release = () => res(answerWith(true, { secure_url: `https://res.example.test/${Math.random()}.jpg` })); })) as never; };
    slow(); await pick();
    await click(tid('step-submit'));
    assert.equal(r.doc().status, 'in_progress');
    assert.match(document.body.textContent ?? '', /still uploading/);
    await act(async () => { release(); await new Promise(res => setTimeout(res, 15)); }); await settle();
    assert.equal(r.doc().findings[0].evidence.length, 2);

    slow(); await pick();
    await r.close();
    await act(async () => { release(); await new Promise(res => setTimeout(res, 15)); });
    assert.equal(r.doc().findings[0].evidence.length, 2);
  } finally { console.log = quiet.log; console.error = quiet.error; globalThis.fetch = realFetch; }
});

test('closing the record or sending the app to the background writes text that was still waiting', async () => {
  const r = await open();
  await click(tid('answer-i1-pass'));
  await type(q('[data-testid="item-i1"] input'), 'app in the background');
  await fire(document, new page.Event('visibilitychange'));
  assert.equal(r.doc().answers.i1.note, 'app in the background');
  await type(q('[data-testid="item-i1"] input'), 'typed then closed');
  await r.close();
  assert.equal(r.doc().answers.i1.note, 'typed then closed');
});

test('offline is said on screen and photos are off', async () => {
  const r = await open();
  Object.defineProperty(page.navigator, 'onLine', { value: false, configurable: true });
  try {
    await fire(page, new page.Event('offline'));
    assert.match(tid('save-status').textContent, /offline/);
    await click(tid('answer-i1-fail'));
    assert.equal(tid(`photo-${r.doc().findings[0].id}`).disabled, true);
  } finally { Object.defineProperty(page.navigator, 'onLine', { value: true, configurable: true }); await r.close(); }
});
