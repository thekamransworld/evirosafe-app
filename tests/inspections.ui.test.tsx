// The inspections screens, rendered once on the server with the context supplied directly (no browser: typing and tapping are
// not exercised here; the logic behind them is in inspections.ui.lib.test.ts and the service tests). What this proves: what each
// role is offered, that every blocked step shows its reason, that scores carry no verdict, that old records are marked read-only,
// and that nothing unsafe (a javascript: link) reaches the page.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ITEMS, PEOPLE, T0, actorOf } from './helpers/inspectionFixtures';
import { InspectionsContext, type InspectionsValue } from '../src/components/inspections/InspectionsContext';
import { InspectionsScreen } from '../src/components/inspections/InspectionsScreen';
import { InspectionCreateModal } from '../src/components/inspections/InspectionCreateModal';
import { InspectionDetailModal } from '../src/components/inspections/InspectionDetailModal';
import { LEGACY_MESSAGE, type InspectionDoc } from '../src/lib/inspections/engine';

const realNow = Date.now;
beforeEach(() => { Date.now = () => T0; });
process.on('exit', () => { Date.now = realNow; });

const users = Object.values(PEOPLE).map(p => ({ id: p.id, name: p.name, org_id: p.org, role: p.role, status: 'active', project_ids: p.projects }));
const TEMPLATES = [{ id: 't1', title: { en: 'Site walk' }, items: [{ id: 'i1', text: { en: 'Housekeeping' } }, { id: 'i2', text: { en: 'Edge protection' } }, { id: 'i3', text: { en: 'Cables' } }] }];
const value = (who: keyof typeof PEOPLE, over: Partial<InspectionsValue> = {}): InspectionsValue => ({
  actor: actorOf(PEOPLE[who]), ready: true, records: [], legacy: [], upgradedLegacy: 0, users,
  projects: [{ id: 'proj', name: 'Tower A' }, { id: 'proj2', name: 'Tower B' }], templates: TEMPLATES, language: 'en',
  create: async () => ({ ok: false, reason: 'not used' }), step: async () => ({ ok: false, reason: 'not used' }), ...over,
});
const show = (v: InspectionsValue, el: React.ReactElement) => renderToStaticMarkup(<InspectionsContext.Provider value={v}>{el}</InspectionsContext.Provider>);
const rec = (id: string, over: Record<string, unknown> = {}): InspectionDoc => ({
  id, org_id: 'org1', project_id: 'proj', kind: 'inspection', number: `INS-2026-00${id.slice(-2).padStart(2, '0')}`, title: `Record ${id}`, status: 'scheduled',
  conductor_id: PEOPLE.conductor.id, creator_id: PEOPLE.planner.id, due_date: '2099-01-01', items: ITEMS, answers: {}, findings: [],
  history: [{ action: 'create', from: 'scheduled', stage: 'scheduled', user_id: PEOPLE.planner.id, user_name: PEOPLE.planner.name, role: 'HSE_OFFICER', timestamp: '2026-11-01T08:00:00.000Z' }], ...over,
}) as unknown as InspectionDoc;

const has = (html: string, testid: string) => html.includes(`data-testid="${testid}"`);
const tag = (html: string, testid: string) => (html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testid}"[^>]*>`)) ?? [''])[0];
const disabled = (html: string, testid: string) => /\sdisabled(=""|\s|>)/.test(tag(html, testid));
const chunk = (html: string, testid: string, close = '</button>') => { const i = html.indexOf(`data-testid="${testid}"`); return i < 0 ? '' : html.slice(i, html.indexOf(close, i)); };
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const optionValues = (html: string) => [...html.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);

const FULL = { i1: { value: 'fail' }, i2: { value: 'partial' }, i3: { value: 'pass' } };
const finding = (id: string, item: string, over: Record<string, unknown> = {}) => ({ id, item_id: item, description: `Problem found at ${item}`, risk: 'High', owner_id: PEOPLE.reviewer.id, due_date: '2026-12-01', ...over });

// ─── the list ─────────────────────────────────────────────────────────────

test('list: loading, and the empty state with a New button only for people who can create', () => {
  const loading = show(value('conductor', { ready: false }), <InspectionsScreen />);
  assert.ok(has(loading, 'loading') && !has(loading, 'record-list') && !has(loading, 'empty'));
  const empty = show(value('conductor'), <InspectionsScreen />);
  assert.ok(has(empty, 'empty') && has(empty, 'new-record'));
  assert.match(text(empty), /No inspections yet/);
  const viewer = show(value('viewer'), <InspectionsScreen />);
  assert.ok(has(viewer, 'empty') && !has(viewer, 'new-record'), 'a read-only client viewer is not offered New');
  const worker = show(value('worker'), <InspectionsScreen />);
  assert.ok(has(worker, 'new-record'), 'a worker may run a quick check');
});

test('list: a record shows its number, kind, stage, project, conductor, due text and (when finished) a plain score', () => {
  const records = [
    rec('a01', { status: 'scheduled', due_date: '2020-01-01' }),
    rec('a02', { status: 'in_progress' }),
    rec('a03', { status: 'submitted', conductor_id: PEOPLE.reviewer.id, score: { percent: 66.7 } }),
  ];
  const html = show(value('conductor', { records }), <InspectionsScreen />);
  const t = text(html);
  assert.ok(has(html, 'record-a01') && has(html, 'record-a02') && has(html, 'record-a03'), 'mine, and a submitted one a supervisor may review');
  const a1 = text(chunk(html, 'record-a01'));
  assert.match(a1, /INS-2026-0001/);
  assert.match(a1, /Inspection/);
  assert.match(a1, /Scheduled/);
  assert.match(a1, /Overdue/);
  assert.match(a1, /Tower A/);
  assert.match(a1, new RegExp(`Conductor: ${PEOPLE.conductor.name}`));
  assert.equal(has(html, 'score-a01'), false, 'no score before it is submitted');
  assert.match(text(chunk(html, 'score-a03', '</span>')), /66\.7%/);
  assert.doesNotMatch(t, /pass rate|compliant|passed the|failed the/i, 'a percentage is shown, never a verdict');
  assert.match(text(chunk(html, 'summary-overdue')), /^.*>?\s*1\s*Overdue/, 'the overdue chip counts the one overdue record');
});

test('list: the default tab is "awaiting me", so someone else\'s to-do is not shown until asked for; nothing matches says how to see all', () => {
  const records = [rec('b01', { conductor_id: PEOPLE.reviewer.id }), rec('b02')];
  const mine = show(value('conductor', { records }), <InspectionsScreen />);
  assert.ok(has(mine, 'record-b02') && !has(mine, 'record-b01'));
  const none = show(value('approver', { records }), <InspectionsScreen />);
  assert.ok(has(none, 'nothing-matches') && !has(none, 'record-list'));
  assert.match(text(none), /Show everything/);
  assert.ok(['me', 'todo', 'review', 'done', 'all'].every(id => has(mine, `tab-${id}`)));
});

test('list: old records are listed apart, marked read-only, and an upgrade is mentioned once', () => {
  const legacy = [{ id: 'old1', title: 'Roof edge check', status: 'Ongoing' }, { id: 'old2', title: 'Crane audit', status: 'Closed' }] as unknown as InspectionDoc[];
  const html = show(value('conductor', { records: [rec('c01')], legacy, upgradedLegacy: 3 }), <InspectionsScreen />);
  assert.ok(has(html, 'legacy-panel'));
  const panel = text(chunk(html, 'legacy-panel', '</details>'));
  assert.match(panel, /Older records from before the numbered system \(2\)/);
  assert.ok(panel.includes(LEGACY_MESSAGE), 'says they are read-only');
  assert.match(panel, /Roof edge check/);
  assert.match(panel, /Ongoing/);
  assert.match(text(chunk(html, 'upgraded-note', '</p>')), /3 older records were moved into the numbered system/);
  const none = show(value('conductor', { records: [rec('c01')] }), <InspectionsScreen />);
  assert.ok(!has(none, 'legacy-panel') && !has(none, 'upgraded-note'));
});

// ─── create ───────────────────────────────────────────────────────────────

test('create: the kinds a role may create, the choices, and quick checks without a due date or conductor', () => {
  const noop = () => {};
  const sup = show(value('conductor'), <InspectionCreateModal onClose={noop} onCreated={noop} />);
  assert.ok(['inspection', 'audit', 'quick'].every(k => has(sup, `kind-${k}`)));
  for (const f of ['title', 'project', 'template', 'due', 'conductor', 'location', 'scope']) assert.ok(has(sup, `field-${f}`), f);
  assert.match(text(sup), /Site walk \(3 items\)/);
  assert.match(text(sup), /Tower A/);
  const conductorOptions = optionValues(chunk(sup, 'field-conductor', '</select>'));
  assert.ok(conductorOptions.includes(PEOPLE.conductor.id) && conductorOptions.includes(PEOPLE.reviewer.id));
  assert.ok(!conductorOptions.includes(PEOPLE.viewer.id) && !conductorOptions.includes(PEOPLE.worker.id), 'only people who may conduct an inspection are offered');
  assert.ok(has(sup, 'field-start-now'), 'a supervisor can start it now and conduct it themselves');

  const worker = show(value('worker'), <InspectionCreateModal onClose={noop} onCreated={noop} />);
  assert.ok(has(worker, 'kind-quick') && !has(worker, 'kind-inspection') && !has(worker, 'kind-audit'));
  assert.ok(!has(worker, 'field-due') && !has(worker, 'field-conductor'), 'a quick check has no due date or conductor to choose');

  const viewer = show(value('viewer'), <InspectionCreateModal onClose={noop} onCreated={noop} />);
  assert.match(text(viewer), /Your role cannot create inspections/);
  assert.ok(!has(viewer, 'field-title'));
});

// ─── one record ───────────────────────────────────────────────────────────

const detail = (who: keyof typeof PEOPLE, r: InspectionDoc, over: Partial<InspectionsValue> = {}) =>
  show(value(who, { records: [r], ...over }), <InspectionDetailModal id={r.id as string} onClose={() => {}} />);

test('record: a blocked step says why; submit stays blocked while items are unanswered, and the person is shown what is missing', () => {
  const r = rec('d01', { status: 'in_progress', answers: { i1: { value: 'pass' } } });
  const html = detail('conductor', r);
  assert.match(text(chunk(html, 'conduct-progress', '</p>')), /Answered 1 of 3 ·/);
  assert.ok(has(html, 'step-submit') && disabled(html, 'step-submit'), 'submit is there but not usable');
  assert.ok(has(html, 'blocked-submit'));
  assert.match(text(chunk(html, 'blocked-submit', '</li>')), /Submit/);
  assert.match(text(chunk(html, 'blocked-submit', '</li>')).toLowerCase(), /answer|item/);
  assert.ok(!has(html, 'actions-hint'));
  assert.ok(/Not answered/.test(text(chunk(html, 'item-i2', '</li>'))), 'the person can find what is still open');
  assert.ok(has(html, 'step-cancel') || has(html, 'blocked-cancel'), 'every step this person has is listed, usable or not');
});

test('record: ready to submit with findings: submit is usable and says how many actions it makes; findings show risk, owner, evidence and no unsafe links', () => {
  const r = rec('d02', {
    status: 'in_progress', answers: FULL,
    findings: [finding('f1', 'i1', { evidence: [{ url: 'https://res.example.test/a.jpg' }] }), finding('f2', 'i2', { risk: 'Low' })],
  });
  const html = detail('conductor', r);
  assert.ok(!disabled(html, 'step-submit'));
  assert.match(text(chunk(html, 'actions-hint', '</p>')), /2 findings become corrective actions/);
  // The read-only list, as a reviewer sees it (the conductor gets the editable cards).
  const list = chunk(detail('reviewer', r), 'findings', '</ul>');
  assert.match(text(list), /High/);
  assert.match(text(list), /Low/);
  assert.match(text(list), new RegExp(`Owner: ${PEOPLE.reviewer.name}`));
  assert.match(list, /href="https:\/\/res\.example\.test\/a\.jpg"/);
  assert.match(list, /rel="noopener noreferrer"/);
  assert.match(text(list), /Becomes an action when submitted/);
});

test('record: a submitted record is closed by somebody else; the conductor sees why they cannot; an administrator may override with a justification', () => {
  const r = rec('d03', { status: 'submitted', conductor_id: PEOPLE.conductor.id, score: { percent: 66.7 }, answers: { i1: { value: 'pass' }, i2: { value: 'pass' }, i3: { value: 'fail' } }, findings: [finding('f1', 'i3', { action_ref: 'ACT-2026-0001', action_id: 'x' })] });
  const approver = detail('approver', r);
  assert.ok(!disabled(approver, 'step-close') && !disabled(approver, 'step-send_back'));
  assert.match(text(chunk(approver, 'score', '</strong>')), /66\.7%/);
  assert.match(text(chunk(approver, 'findings', '</ul>')), /ACT-2026-0001/);
  const own = detail('conductor', r);
  assert.ok(disabled(own, 'step-close'), 'the conductor cannot close their own record');
  assert.ok(has(own, 'blocked-close'));
  assert.ok(text(chunk(own, 'blocked-close', '</li>')).length > 20, 'with a reason in words');
  const admin = detail('admin', rec('d04', { status: 'submitted', conductor_id: PEOPLE.admin.id, score: { percent: 100 } }));
  assert.ok(has(admin, 'step-close') && !disabled(admin, 'step-close'), 'an administrator may override, and is then asked for a justification');
  const lock = detail('conductor', r);
  assert.ok(has(lock, 'step-bar'));
});

test('record: reopen for an approver on a closed record; a quick check cannot be reopened; a cancelled record has nothing to do', () => {
  const closed = rec('d05', { status: 'closed', conductor_id: PEOPLE.reviewer.id, score: { percent: 80 } });
  const a = detail('approver', closed);
  assert.ok(has(a, 'step-reopen') && !disabled(a, 'step-reopen'));
  const quick = rec('d06', { status: 'closed', kind: 'quick', conductor_id: PEOPLE.worker.id });
  assert.ok(!has(detail('approver', quick), 'step-reopen'), 'a quick check is not reopened');
  const cancelled = rec('d07', { status: 'cancelled' });
  assert.match(text(chunk(detail('approver', cancelled), 'step-bar', '</p>')), /Nothing to do on this record/);
});

test('record: an old record is marked read-only with no steps; a moved record says where it came from; a missing one says so', () => {
  const old = { id: 'old1', org_id: 'org1', project_id: 'proj', title: 'Roof edge check', status: 'Ongoing', conductor_id: PEOPLE.conductor.id } as unknown as InspectionDoc;
  const html = show(value('conductor', { legacy: [old] }), <InspectionDetailModal id="old1" onClose={() => {}} />);
  assert.ok(text(chunk(html, 'legacy-banner', '</p>')).includes(LEGACY_MESSAGE));
  assert.ok(!has(html, 'step-bar') && !has(html, 'progress'));
  assert.match(text(html), /Older record/);
  assert.match(text(html), /Ongoing/);
  const moved = rec('d08', { status: 'closed', legacy_id: 'oi1', legacy_status: 'Approved', conductor_id: PEOPLE.reviewer.id, score: { percent: 50 } });
  assert.match(text(chunk(detail('conductor', moved), 'upgraded-from', '</p>')), /Moved from the old system \(record oi1, status "Approved"\)/);
  const missing = show(value('conductor'), <InspectionDetailModal id="nope" onClose={() => {}} />);
  assert.match(text(missing), /not available any more/);
});

test('record: the history lists the newest first, names who did it, and flags an override with its justification', () => {
  const r = rec('d09', {
    status: 'closed', conductor_id: PEOPLE.admin.id, score: { percent: 90 },
    history: [
      { action: 'migrate', from: 'closed', stage: 'closed', user_id: PEOPLE.admin.id, user_name: 'The Admin', role: 'ADMIN', timestamp: '2026-11-02T08:00:00.000Z', note: 'Moved from the old system.' },
      { action: 'close', from: 'submitted', stage: 'closed', user_id: PEOPLE.admin.id, user_name: 'The Admin', role: 'ADMIN', timestamp: '2026-11-03T08:00:00.000Z', override: true, justification: 'Nobody else was on site that day.' },
    ],
  });
  const html = detail('approver', r);
  const hist = chunk(html, 'history', '</ol>');
  assert.ok(hist.indexOf('Close') < hist.indexOf('Moved from the old system'), 'newest first');
  assert.match(text(hist), /The Admin · ADMIN/);
  assert.match(text(hist), /Override/);
  assert.match(text(hist), /Justification: Nobody else was on site that day\./);
});

test('record: a photo link that is not a safe https link (from an old or edited record) is never put on the page', () => {
  const r = rec('d10', { status: 'closed', conductor_id: PEOPLE.reviewer.id, score: { percent: 50 }, answers: FULL,
    findings: [finding('f1', 'i1', { evidence: [{ url: 'javascript:alert(1)' }, { url: 'http://insecure.example.test/b.jpg' }, { url: 'https://res.example.test/ok.jpg' }] })] });
  const html = detail('approver', r);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /http:\/\/insecure/);
  assert.match(html, /href="https:\/\/res\.example\.test\/ok\.jpg"/);
});

// ─── conducting ───────────────────────────────────────────────────────────

test('conducting: only the conductor, only while in progress, gets the answer buttons and the finding cards', () => {
  const r = rec('d10', {
    status: 'in_progress', answers: { i1: { value: 'fail', note: 'seen twice' } },
    findings: [finding('f1', 'i1', { evidence: [{ url: 'javascript:alert(1)' }] }), finding('f2', 'i1', { action_id: 'a1', action_ref: 'ACT-2026-0001' })],
  });
  const html = detail('conductor', r);
  assert.ok(has(html, 'conduct') && has(html, 'save-status') && has(html, 'add-general'));
  assert.ok(!has(html, 'items') && !has(html, 'findings') && !has(html, 'progress'), 'nothing is shown twice');
  assert.match(tag(html, 'answer-i1-fail'), /aria-pressed="true"/);
  assert.match(tag(html, 'answer-i1-pass'), /aria-pressed="false"/);
  assert.match(tag(html, 'risk-f1-High'), /aria-pressed="true"/);
  assert.ok(has(html, 'photo-f1') && html.includes('seen twice'));
  assert.ok(!has(html, 'photo-f2') && !has(html, 'risk-f2-High'), 'a finding with an action is read only');
  assert.match(text(html), /Already action ACT-2026-0001/);
  assert.ok(!html.includes('javascript:'));
  for (const who of ['reviewer', 'viewer'] as const) assert.ok(!has(detail(who, r), 'conduct'));
  assert.ok(!has(detail('conductor', rec('d11', { status: 'scheduled' })), 'conduct'));
});
