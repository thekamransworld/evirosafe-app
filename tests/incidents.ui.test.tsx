// The incident screens, rendered on the server with realistic fixtures. This is NOT a browser: it proves every screen
// renders without throwing for every stage, role and report type, and that the right controls (and the right
// reasons) appear for the right people. Clicking and typing are not exercised here.
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

// React's server renderer puts <!-- --> between adjacent text nodes, and escapes text; make assertions read naturally.
const rts = (el: React.ReactElement) => renderToString(el).replace(/<!-- -->/g, '');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

import { ctx } from './helpers/fakeContexts';
import { NON_INCIDENT_TYPES, STAGES, STAGE_HELP, STAGE_LABEL, STEPS, type Stage, type StepId } from '../src/lib/incidents/model';
import { LEGACY_MESSAGE, availableSteps, type IncidentDoc } from '../src/lib/incidents/engine';
import { IncidentWorkflow } from '../src/components/incidents/IncidentWorkflow';
import { IncidentHistory } from '../src/components/incidents/IncidentHistory';
import { ReportDetailModal } from '../src/components/ReportDetailModal';
import { Reports } from '../src/components/Reports';
import { InjuryNote, InjuryRows, initialInjuryState } from '../src/components/incidents/InjuryDetails';
import { ToastProvider } from '../src/components/ui/Toast';

(globalThis as any).window = { location: { href: 'http://localhost/' }, confirm: () => true };

// ─── fixtures ─────────────────────────────────────────────────────────────

const people = {
  creator: { id: 'creator', name: 'Cathy Creator', role: 'SUPERVISOR' },
  reviewer: { id: 'rev', name: 'Rita Reviewer', role: 'HSE_OFFICER' },
  approver: { id: 'app', name: 'Ali Approver', role: 'HSE_MANAGER' },
  orgAdmin: { id: 'oadm', name: 'Olga Org', role: 'ORG_ADMIN' },
  admin: { id: 'adm', name: 'Ada Admin', role: 'ADMIN' },
  worker: { id: 'w', name: 'Wasim Worker', role: 'WORKER' },
  viewer: { id: 'v', name: 'Client Viewer', role: 'CLIENT_VIEWER' },
  inspector: { id: 'ins', name: 'Ina Inspector', role: 'INSPECTOR' },
  lead: { id: 'lead', name: 'Lee Lead', role: 'CUSTOM_SITE_LEAD' },
} as const;
type Who = keyof typeof people;
const WHO = Object.keys(people) as Who[];
const usersList = Object.values(people).map(p => ({ id: p.id, org_id: 'org1', name: p.name, role: p.role, email: `${p.id}@x.com`, status: 'active', project_ids: ['proj'] }));
const NOW = Date.now();
const ts = (ms: number) => ({ toMillis: () => ms });
const SUMMARY = 'The board was not tied off; the carrier lost grip on the <stairs> & fell.';

/** A numbered report in a given stage, with the records that stage has. The reporter is the worker. */
function report(stage: Stage, over: Record<string, any> = {}): IncidentDoc {
  const at = ['draft', 'submitted', 'under_review', 'investigation', 'pending_closure', 'closed'].indexOf(stage);
  const base: any = {
    id: 'r1', org_id: 'org1', project_id: 'proj', number: 'INC-2026-0007', report_year: 2026, type: 'Near Miss', status: stage,
    reporter_id: 'w', creator_id: 'w', description: 'A scaffold board slipped', location: { text: 'Level 3 east stairwell' },
    occurred_at: '2026-11-10T08:30', risk_pre_control: { severity: 2, likelihood: 2 }, capa: [], acknowledgements: [],
    history: [{ action: 'create', from: 'submitted', stage: 'submitted', user_id: 'w', user_name: 'Wasim Worker', role: 'WORKER', timestamp: new Date(NOW - 5e6).toISOString() }],
    stage_times: { submitted: ts(NOW - 5e6) }, last_transition_at: ts(NOW - 1e6), updated_at: ts(NOW - 1e6),
  };
  if (at >= 3) { base.triage = { by: 'rev', at: ts(NOW - 4e6), classification: 'Moderate', actual_severity: 2, potential_severity: 3, rca_required: false }; base.investigator_id = 'creator'; base.classification = 'Moderate'; }
  if (at >= 4) base.investigation = { by: 'creator', at: ts(NOW - 3e6), summary: SUMMARY };
  if (at >= 5) base.closure = { by: 'app', at: ts(NOW - 2e6), note: 'Verified on site' };
  return { ...base, ...over };
}

function setup(who: Who | null, list: any[], o: { rcas?: any[]; linkedActions?: any[]; actionItems?: any[] } = {}) {
  const p = who ? people[who] : null;
  ctx.app = { activeUser: p, usersList, activeOrg: { id: 'org1' }, can: () => true };
  ctx.data = {
    reportList: list, actionActor: p ? { id: p.id, name: p.name, role: p.role } : null,
    handleIncidentStep: async () => ({ ok: true }), handleAcknowledgeReport: () => {},
    gateContextFor: () => ({ linkedActions: o.linkedActions ?? [], rcaRecords: o.rcas ?? [] }),
    rcaRecords: o.rcas ?? [], actionItems: o.actionItems ?? [], projects: [{ id: 'proj', name: 'Tower A' }],
  };
  ctx.modal = { setSelectedReport: () => {}, setIsReportCreationModalOpen: () => {} };
}

const openTag = (html: string, id: string) => new RegExp(`<button[^>]*data-testid="istep-${id}"[^>]*>`).exec(html)?.[0];

// ─── the workflow bar: every stage, role and type ─────────────────────────

test('workflow: for every stage, role and report type, the bar shows exactly the steps that apply, enabled or locked with a reason', () => {
  let cells = 0;
  for (const type of ['Near Miss', 'Positive Observation']) for (const stage of STAGES) for (const who of WHO) {
    const doc = report(stage, { type });
    setup(who, [doc]);
    const html = rts(<IncidentWorkflow report={doc} />);
    const label = `${type} / ${stage} / ${who}`;
    const options = availableSteps(doc, people[who], { linkedActions: [], rcaRecords: [] });
    assert.ok(html.includes('data-testid="incident-workflow"'), label);
    assert.ok(html.includes(`data-testid="incident-number">INC-2026-0007<`), `${label}: the number`);
    assert.ok(html.includes(STAGE_LABEL[stage]) && html.includes(esc(STAGE_HELP[stage])), `${label}: the stage and what it means`);
    for (const id of Object.keys(STEPS) as StepId[]) {
      const tag = openTag(html, id);
      const option = options.find(o => o.def.id === id);
      if (!option) { assert.equal(tag, undefined, `${label}: no ${id} button`); continue; }
      assert.ok(tag, `${label}: a ${id} button`);
      assert.equal(/\sdisabled=""/.test(tag!), !option.enabled, `${label}: ${id} is ${option.enabled ? 'enabled' : 'locked'}`);
      assert.ok(tag!.includes(`aria-disabled="${!option.enabled}"`), `${label}: ${id} aria-disabled`);
      const blocked = new RegExp(`data-testid="iblocked-${id}"`).test(html);
      assert.equal(blocked, !option.enabled || !!option.needsOverride, `${label}: ${id} explains itself only when locked or needing an override`);
      if (blocked) assert.ok(html.includes(esc(option.reason!)), `${label}: ${id} says why`);
    }
    if (options.length === 0) assert.ok(html.includes('Nothing to do on this report at the moment.'), label);
    else assert.ok(!html.includes('Nothing to do on this report'), label);
    cells++;
  }
  assert.equal(cells, 2 * 7 * 9);
});

test('workflow: the cells that matter, checked by hand rather than against the engine', () => {
  const html = (who: Who, doc: IncidentDoc, o: Parameters<typeof setup>[2] = {}) => { setup(who, [doc], o); return rts(<IncidentWorkflow report={doc} />); };
  const enabled = (h: string, id: string) => { const t = openTag(h, id); return !!t && !/\sdisabled=""/.test(t); };
  // submitted: the HSE reviewer can take it; the reporter can withdraw it but not review it
  const sub = report('submitted');
  assert.equal(enabled(html('reviewer', sub), 'start_review'), true);
  assert.equal(enabled(html('worker', sub), 'start_review'), false);
  assert.match(html('worker', sub), /Your role \(WORKER\) cannot take for review/);
  assert.equal(enabled(html('worker', sub), 'withdraw'), true);
  assert.equal(enabled(html('reviewer', sub), 'withdraw'), false);
  assert.match(html('reviewer', sub), /Only the person who reported it can do this\./);
  // an HSE officer who reported it cannot review it; an administrator may, in writing
  const own = report('submitted', { reporter_id: 'rev' });
  assert.match(html('reviewer', own), /You reported this, so someone else must review it \(segregation of duties\)\./);
  assert.equal(enabled(html('reviewer', own), 'start_review'), false);
  const adminOwn = html('admin', report('submitted', { reporter_id: 'adm' }));
  assert.equal(enabled(adminOwn, 'start_review'), true, 'clickable: it opens the form that asks for the written justification');
  assert.match(adminOwn, /<li[^>]*data-testid="iblocked-start_review"[^>]*>.*As an administrator you can override this with a written justification\./s);
  // a client viewer can do nothing at all
  for (const stage of ['submitted', 'investigation', 'pending_closure', 'closed'] as Stage[]) {
    const h = html('viewer', report(stage));
    for (const id of Object.keys(STEPS)) { const t = openTag(h, id); if (t) assert.ok(/\sdisabled=""/.test(t), `viewer: ${stage}/${id} is locked`); }
  }
  // closing: only an approver who did not report or investigate; open actions need a written pass
  const pc = report('pending_closure');
  assert.equal(enabled(html('approver', pc), 'close'), true);
  assert.equal(enabled(html('reviewer', pc), 'close'), false);
  assert.equal(enabled(html('creator', pc), 'close'), false, 'the investigator is not an approver');
  const recorded = report('pending_closure', { investigation: { by: 'app', summary: SUMMARY } });
  assert.match(html('approver', recorded), /You recorded the investigation, so someone else must close it \(segregation of duties\)\./);
  const open = html('approver', pc, { linkedActions: [{ status: 'OPEN' }] });
  assert.equal(enabled(open, 'close'), true, 'an approver can pass it in writing');
  assert.match(open, /<li[^>]*data-testid="iblocked-close"[^>]*>.*1 linked action is not yet verified and closed\./s);
  // a required root-cause analysis cannot be passed by anyone
  const needs = report('investigation', { triage: { by: 'rev', classification: 'Major', actual_severity: 4, potential_severity: 4, rca_required: true } });
  for (const who of ['creator', 'approver', 'admin'] as Who[]) {
    const h = html(who, needs, { rcas: [] });
    assert.equal(enabled(h, 'complete_investigation'), false, who);
    assert.match(h, /root-cause analysis \(RCA\) is required/);
  }
  assert.equal(enabled(html('creator', needs, { rcas: [{ id: 'rca1', report_id: 'r1' }] }), 'complete_investigation'), true);
  assert.equal(enabled(html('creator', needs, { rcas: [{ id: 'rca1', report_id: 'another' }] }), 'complete_investigation'), false);
  // an observation is filed, not reviewed
  const obs = html('reviewer', report('submitted', { type: 'Positive Observation' }));
  assert.equal(enabled(obs, 'file_record'), true); assert.equal(openTag(obs, 'start_review'), undefined);
  assert.ok(NON_INCIDENT_TYPES.includes('Positive Observation'));
  // finished reports: closed can be reopened by an approver only; cancelled offers nothing
  assert.equal(enabled(html('approver', report('closed')), 'reopen'), true);
  assert.equal(enabled(html('reviewer', report('closed')), 'reopen'), false);
  assert.ok(html('approver', report('cancelled')).includes('Nothing to do on this report at the moment.'));
});

test('workflow: the number, the records, the badges, and the live copy of the report', () => {
  setup('reviewer', []);
  const inv = report('investigation');
  setup('reviewer', [inv]);
  let h = rts(<IncidentWorkflow report={inv} />);
  assert.match(h, /data-testid="incident-records"/);
  for (const s of ['Classification', 'Moderate', 'Severity (actual / potential)', '2 / 3', 'Investigator', 'Cathy Creator']) assert.ok(h.includes(s), s);
  assert.ok(!h.includes('Root-cause analysis required') && !h.includes('Upgraded'));
  const pc = report('pending_closure');
  setup('reviewer', [pc]); h = rts(<IncidentWorkflow report={pc} />);
  assert.ok(h.includes('Investigation summary') && h.includes(esc(SUMMARY)), 'the summary is shown, and its markup is escaped');
  const closed = report('closed', { upgraded: true, triage: { by: 'rev', classification: 'Major', actual_severity: 4, potential_severity: 4, rca_required: true } });
  setup('reviewer', [closed]); h = rts(<IncidentWorkflow report={closed} />);
  assert.ok(h.includes('Closure note') && h.includes('Verified on site'));
  assert.ok(h.includes('Root-cause analysis required') && h.includes('Upgraded'));
  // a report with no records shows no records block
  const sub = report('submitted'); setup('reviewer', [sub]);
  assert.ok(!rts(<IncidentWorkflow report={sub} />).includes('incident-records'));
  // the screen follows the live list, not the copy it was opened with
  const stale = report('submitted'); setup('reviewer', [report('under_review')]);
  h = rts(<IncidentWorkflow report={stale} />);
  assert.ok(h.includes(STAGE_LABEL.under_review) && h.includes(esc(STAGE_HELP.under_review)));
  assert.ok(openTag(h, 'assign_investigation') && !openTag(h, 'start_review'));
});

test('workflow: an old report says it is read-only, and nothing can be clicked; before the person is known, nothing is shown', () => {
  const legacy = report('submitted', { number: undefined });
  for (const who of WHO) {
    setup(who, [legacy]);
    const h = rts(<IncidentWorkflow report={legacy} />);
    assert.ok(h.includes('data-testid="incident-legacy"') && h.includes(esc(LEGACY_MESSAGE)), who);
    assert.ok(!h.includes('data-testid="istep-') && !h.includes('incident-bar'), `${who}: no buttons on an old report`);
  }
  const doc = report('submitted');
  setup(null, [doc]);
  const h = rts(<IncidentWorkflow report={doc} />);
  assert.ok(h.includes('Checking who you are'));
  assert.ok(!h.includes('istep-'));
});

// ─── history ──────────────────────────────────────────────────────────────

test('history: newest first, with overrides flagged and justified, changes spelled out, and the old kinds of entry labelled', () => {
  const t = (n: number) => new Date(NOW - (10 - n) * 60_000).toISOString();
  const doc = report('investigation', {
    history: [
      { action: 'upgrade', from: 'submitted', stage: 'submitted', user_id: 'oadm', user_name: 'Olga Org', role: 'ORG_ADMIN', timestamp: t(1), note: 'Upgraded from the old incident system.' },
      { action: 'start_review', from: 'submitted', stage: 'under_review', user_id: 'adm', user_name: 'Ada Admin', role: 'ADMIN', timestamp: t(2), override: true, justification: 'Only HSE person on site' },
      { action: 'assign_investigation', from: 'under_review', stage: 'investigation', user_id: 'rev', user_name: 'Rita Reviewer', role: 'HSE_OFFICER', timestamp: t(3) },
      { action: 'reassign_investigator', from: 'investigation', stage: 'investigation', user_id: 'app', user_name: '', role: 'HSE_MANAGER', timestamp: t(4), note: 'Moved to <nights>', changes: { investigator_id: { from: 'creator', to: 'w' } } },
      { action: 'brand_new_step', from: 'investigation', stage: 'investigation', user_id: 'x', user_name: 'Someone', role: 'WORKER', timestamp: 'not a date' },
    ],
  });
  const h = rts(<IncidentHistory report={doc} users={usersList} />);
  const at = (s: string) => h.indexOf(s);
  assert.ok(at('brand new step') > -1 && at('brand new step') < at('Change investigator') && at('Change investigator') < at('Classify and assign investigator') && at('Classify and assign investigator') < at('Take for review') && at('Take for review') < at('Upgraded from the old system'), 'newest first');
  assert.ok(h.includes('Upgraded from the old system'));
  assert.equal((h.match(/>Override</g) ?? []).length, 1, 'one override, flagged');
  assert.ok(h.includes('Written justification:') && h.includes('Only HSE person on site'));
  assert.ok(h.includes('investigator id: Cathy Creator → Wasim Worker'), 'a change of investigator names the people');
  assert.ok(h.includes(esc('Moved to <nights>')), 'a note is shown, escaped');
  assert.ok(h.includes('Ali Approver (hse manager)'), 'a missing name falls back to the user list');
  assert.ok(h.includes('(hse manager)') && h.includes('(org admin)'), 'roles are shown in words');
  assert.ok(h.includes('The database&#x27;s own clock stamped the latest change at'), 'it says whose clock the latest time is');
  // an entry with a bad timestamp still renders, without a time
  assert.ok(h.includes('Someone (worker)'));
  // no history
  assert.ok(rts(<IncidentHistory report={report('submitted', { history: [] })} users={usersList} />).includes('No workflow activity recorded yet.'));
  assert.ok(rts(<IncidentHistory report={report('submitted', { history: undefined })} users={usersList} />).includes('No workflow activity recorded yet.'));
});

// ─── the detail modal and the register ────────────────────────────────────

const modal = (who: Who, doc: any, o: Parameters<typeof setup>[2] = {}) => {
  setup(who, [doc], o);
  const p = people[who];
  return rts(<ToastProvider><ReportDetailModal report={doc} users={usersList as any} activeUser={p as any} onClose={() => {}} onAcknowledgeReport={() => {}} /></ToastProvider>);
};

test('detail modal: opens on the Workflow tab with the number, for every stage and role, and counts history in the Audit tab', () => {
  for (const type of ['Near Miss', 'Leadership Event']) for (const stage of STAGES) for (const who of WHO) {
    const doc = report(stage, { type, description: type === 'Leadership Event' ? '' : 'A scaffold board slipped' });
    const h = modal(who, doc);
    const label = `${type}/${stage}/${who}`;
    assert.ok(h.includes('data-testid="incident-workflow"'), `${label}: the workflow is the first thing`);
    assert.ok(h.includes('INC-2026-0007'), `${label}: the number`);
    assert.ok(h.indexOf('>Workflow<') > -1 && h.indexOf('>Workflow<') < h.indexOf('>Overview<'), `${label}: Workflow is the first tab`);
    assert.ok(h.includes('Audit (1)'), `${label}: the audit tab counts the history`);
  }
  // an old report: the legacy notice, and its old audit trail is what the Audit tab counts
  const legacy: any = report('submitted', { number: undefined, history: undefined, audit_trail: [{ user_id: 'w', timestamp: new Date(NOW).toISOString(), action: 'Report Created' }, { user_id: 'rev', timestamp: new Date(NOW).toISOString(), action: 'Reviewed' }] });
  const h = modal('reviewer', legacy);
  assert.ok(h.includes('data-testid="incident-legacy"') && h.includes('Audit (2)'));
  // both: an upgraded report counts its history and its old audit trail
  const both = modal('reviewer', report('under_review', { upgraded: true, audit_trail: [{ user_id: 'w', timestamp: new Date(NOW).toISOString(), action: 'Report Created' }] }));
  assert.ok(both.includes('Audit (2)') && both.includes('Upgraded'));
  // the old status names that no longer exist still render rather than crash
  for (const status of ['under_investigation', 'pending_action', 'active', 'Something else']) assert.ok(modal('reviewer', report('submitted', { status })).includes('INC-2026-0007'), status);
});

test('register: every report shows its number and stage; old reports show without a number; drafts and cancelled ones are listed', () => {
  const list: IncidentDoc[] = [
    ...STAGES.map((s, i) => report(s, { id: `r${i}`, number: `INC-2026-${String(i + 1).padStart(4, '0')}`, description: `Report in ${s}` })),
    report('submitted', { id: 'old', number: undefined, description: 'An old report' }),
  ];
  setup('reviewer', list);
  const h = rts(<Reports />);
  for (let i = 0; i < STAGES.length; i++) assert.ok(h.includes(`INC-2026-${String(i + 1).padStart(4, '0')}`), `number ${i + 1}`);
  assert.equal((h.match(/data-testid="report-number"/g) ?? []).length, STAGES.length, 'only numbered reports show a number');
  // each card names its own stage, right after its number
  const LABEL: Record<string, string> = { draft: 'Draft', submitted: 'Submitted', under_review: 'Under Review', investigation: 'Investigation', pending_closure: 'Awaiting closure', closed: 'Closed', cancelled: 'Cancelled' };
  STAGES.forEach((s, i) => { const n = `INC-2026-${String(i + 1).padStart(4, '0')}`; const from = h.indexOf(`${n}<`); assert.ok(from > -1 && h.slice(from, from + 700).includes(`>${LABEL[s]}<`), `${n} shows ${LABEL[s]}`); });
  assert.ok(h.includes('An old report'));
  for (const who of WHO) { setup(who, list); assert.ok(rts(<Reports />).includes('INC-2026-0001'), who); }
  setup('viewer', []);
  assert.doesNotThrow(() => rts(<Reports />));
});

// ─── source guards: behaviour that no server render can exercise ──────────

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const source = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

test('guard: the report form stays open, with what was typed, when saving fails', () => {
  const form = source('src/components/ReportCreationModal.tsx');
  const at = form.indexOf('const saved = await handleCreateReport(');
  assert.ok(at > -1, 'the form waits for the outcome of saving');
  const check = form.indexOf('if (saved === false)', at);
  const close = form.indexOf('onClose();', at);
  assert.ok(check > at && check < close, 'the failure check comes before the form is closed');
  assert.match(form.slice(check, close), /return;/, 'a failed save returns without closing');
  const contexts = source('src/contexts.tsx');
  assert.match(contexts, /handleCreateReport: \(data: any\) => Promise<boolean>;/, 'handleCreateReport reports whether it saved');
  assert.match(contexts, /return r\.ok === true;/);
});

test('guard: every statistics screen leaves out drafts and cancelled reports', () => {
  for (const f of ['src/components/HseStatistics.tsx', 'src/components/kpi/KpiDashboard.tsx', 'src/components/dashboard/DragDropDashboard.tsx', 'src/components/export/DataExportHub.tsx']) {
    const text = source(f);
    assert.match(text, /import \{ countsInStatistics \} from '[./]+\/lib\/incidents\/model';/, `${f} imports the rule`);
    assert.match(text, /\.filter\(countsInStatistics\)/, `${f} applies it`);
  }
  // the export of the register itself keeps every report, and reads the fields reports really have
  const hub = source('src/components/export/DataExportHub.tsx');
  assert.match(hub, /inRange\(r\.occurred_at \|\| r\.reported_at, ctx\.periodRange\)/);
  assert.ok(!hub.includes('incident_date'), 'no column or filter on a field that reports do not have');
});

// ─── private injury details ───────────────────────────────────────────────

test('injury details: where it starts, and what is said while loading, when restricted, or when it fails', () => {
  const rep = { id: 'r1', number: 'INC-2026-0007', reporter_id: 'w', investigator_id: 'inv' };
  assert.deepEqual(initialInjuryState({ ...rep, number: undefined }, people.admin), { state: 'none' }, 'an old report keeps its details inside the report');
  assert.deepEqual(initialInjuryState(null, people.admin), { state: 'none' });
  assert.deepEqual(initialInjuryState(rep, people.viewer), { state: 'restricted' });
  assert.deepEqual(initialInjuryState(rep, people.creator), { state: 'restricted' }, 'a supervisor who is not the investigator');
  assert.deepEqual(initialInjuryState(rep, null), { state: 'restricted' });
  for (const who of ['worker', 'reviewer', 'approver', 'orgAdmin', 'admin'] as Who[]) assert.deepEqual(initialInjuryState(rep, people[who]), { state: 'loading' }, who);
  assert.deepEqual(initialInjuryState(rep, { id: 'inv', role: 'SUPERVISOR' }), { state: 'loading' }, 'the investigator');

  const note = (state: any, type?: string) => rts(<InjuryNote state={state} type={type} />);
  assert.ok(note({ state: 'loading' }, 'Lost Time Injury (LTI)').includes('Loading injury details'));
  const restricted = note({ state: 'restricted' }, 'Lost Time Injury (LTI)');
  assert.ok(restricted.includes('data-testid="injury-restricted"') && restricted.includes('Injury details are restricted to HSE staff, the reporter and the investigator.'));
  const failed = note({ state: 'error', reason: 'The live connection dropped.' }, 'Accident');
  assert.ok(failed.includes('data-testid="injury-error"') && failed.includes('The live connection dropped.'));
  for (const state of [{ state: 'ready', injury: {} }, { state: 'none' }]) assert.equal(note(state, 'Lost Time Injury (LTI)'), '', state.state);
  // a report with no injury section never says anything about injuries
  for (const state of [{ state: 'loading' }, { state: 'restricted' }, { state: 'error', reason: 'x' }]) {
    assert.equal(note(state, 'Near Miss'), '', state.state); assert.equal(note(state, undefined), '');
  }
});

test('injury rows: the right rows or note for each person, and an old report still shows what it carries', () => {
  const Row = ({ label, value }: { label: string; value: string }) => <p data-testid="row">{label}: {value}</p>;
  const draw = (doc: any, who: Who | null) => rts(<InjuryRows report={doc} actor={who ? people[who] : null} Row={Row} />);
  const injuryDoc = (over: Record<string, any> = {}) => report('submitted', { type: 'Lost Time Injury (LTI)', details: {}, ...over });
  // a new report: the details are not in it. Someone who may not read the document is told so; someone who may sees it loading
  for (const who of ['viewer', 'creator'] as Who[]) { const h = draw(injuryDoc(), who); assert.ok(h.includes('data-testid="injury-restricted"') && !h.includes('data-testid="row"'), who); }
  for (const who of ['worker', 'reviewer', 'approver', 'orgAdmin', 'admin'] as Who[]) { const h = draw(injuryDoc(), who); assert.ok(h.includes('data-testid="injury-loading"') && !h.includes('data-testid="row"'), who); }
  assert.ok(draw(injuryDoc({ investigator_id: 'creator' }), 'creator').includes('data-testid="injury-loading"'), 'the investigator');
  assert.ok(draw(injuryDoc(), null).includes('injury-restricted'), 'nobody signed in');
  // an old report still carries its details inside it, and they show to anyone who could already read them
  const old = injuryDoc({ number: undefined, details: { person_name: 'Omar Old', nature_of_injury: 'Burn', unrelated: 'x' } });
  for (const who of ['viewer', 'reviewer', 'worker'] as Who[]) {
    const h = draw(old, who);
    assert.ok(h.includes('Injured person: Omar Old') && h.includes('Nature of injury: Burn'), who);
    assert.ok(!h.includes('unrelated') && !h.includes('injury-restricted'), `${who}: nothing else, and no note for an old report`);
  }
  // numbered but upgraded from an old report: its details are still inside it until they are moved
  const upgraded = injuryDoc({ upgraded: true, details: { person_name: 'Omar Old' } });
  assert.ok(draw(upgraded, 'reviewer').includes('Injured person: Omar Old'));
  // other report types say nothing about injuries
  for (const who of WHO) { const h = draw(report('submitted'), who); assert.ok(!h.includes('injury-') && !h.includes('data-testid="row"'), who); }
});

test('guard: the detail modal reads injury details from the private document, not from the report', () => {
  const src = source('src/components/ReportDetailModal.tsx');
  assert.ok(!src.includes('(report.details as any)?.person_name') && !src.includes('nature_of_injury'), 'no direct read of injury fields');
  assert.match(src, /<InjuryRows report=\{report as any\} actor=\{activeUser as any\} Row=\{InjuryRow\} \/>/);
  // and a screen that shows the Overview renders it for every person and report without failing
  for (const who of WHO) assert.doesNotThrow(() => modal(who, report('submitted', { type: 'Lost Time Injury (LTI)', details: {} })), who);
});
