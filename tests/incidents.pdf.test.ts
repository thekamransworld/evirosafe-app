// The incident report PDF. The content is checked as a plain model (exactly what is printed, and what is not, above
// all the private injury details), and the drawing is checked with the real jsPDF: pages, footers, a confidential
// marker, and that nothing runs into the footer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { jsPDF } from 'jspdf';

import { buildIncidentPdf, buildIncidentPdfModel, incidentPdfFileName, msOf, type IncidentPdfInput } from '../src/lib/incidents/pdf';
import { PRIVATE_DETAIL_KEYS, STAGES, STAGE_LABEL } from '../src/lib/incidents/model';

const NOW = Date.UTC(2026, 10, 20, 9, 30);
const fmt = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const people = [{ id: 'w', name: 'Wasim Worker' }, { id: 'rev', name: 'Rita Reviewer' }, { id: 'inv', name: 'Cathy Creator' }, { id: 'app', name: 'Ali Approver' }];
const ts = (iso: string) => ({ toMillis: () => Date.parse(iso) });
const INJURY = { person_name: 'Omar Test', designation: 'Rigger', nature_of_injury: 'Sprain', body_part_affected: 'Ankle', treatment_given: 'Ice pack' };

const E = (o: Record<string, unknown>) => ({ from: 'submitted', stage: 'submitted', user_id: 'w', user_name: 'Wasim Worker', role: 'WORKER', timestamp: '2026-11-10T09:10:00.000Z', ...o });
const HISTORY = [
  E({ action: 'create' }),
  E({ action: 'start_review', stage: 'under_review', user_id: 'rev', user_name: 'Rita Reviewer', role: 'HSE_OFFICER', timestamp: '2026-11-10T09:40:00.000Z' }),
  E({ action: 'assign_investigation', from: 'under_review', stage: 'investigation', user_id: 'rev', user_name: 'Rita Reviewer', role: 'HSE_OFFICER', timestamp: '2026-11-10T10:00:00.000Z' }),
  E({ action: 'reassign_investigator', from: 'investigation', stage: 'investigation', user_id: 'app', user_name: '', role: 'HSE_MANAGER', note: 'Moved to nights', changes: { investigator_id: { from: 'inv', to: 'w' } }, timestamp: '2026-11-11T10:00:00.000Z' }),
  E({ action: 'complete_investigation', from: 'investigation', stage: 'pending_closure', user_id: 'inv', user_name: 'Cathy Creator', role: 'SUPERVISOR', note: 'The board was not tied off.', timestamp: '2026-11-12T10:00:00.000Z' }),
  E({ action: 'close', from: 'pending_closure', stage: 'closed', user_id: 'adm', user_name: 'Ada Admin', role: 'ADMIN', note: 'Closed', override: true, justification: 'Sole HSE person on site', timestamp: '2026-11-15T10:00:00.000Z' }),
];
const report = (over: Record<string, any> = {}): any => ({
  id: 'abc123', number: 'INC-2026-0007', type: 'Lost Time Injury (LTI)', status: 'closed', project_id: 'proj', reporter_id: 'w', investigator_id: 'inv',
  occurred_at: '2026-11-10T08:30', reported_at: '2026-11-10T09:10:00.000Z', location: { text: 'Level 3 east stairwell', specific_area: 'Landing' },
  description: 'A scaffold board slipped while it was being carried up.', immediate_actions: 'Area cordoned off.', conditions: 'Wet stairs.',
  risk_pre_control: { severity: 3, likelihood: 2 }, classification: 'Major', root_cause: 'Equipment Failure',
  evidence_urls: ['https://res.example.com/a.jpg', 'https://res.example.com/b.jpg'],
  details: { potential_consequence: 'Fall from height', coaching_given: false, empty: '', tags: ['a', 'b'], nested: { x: 1 } },
  triage: { by: 'rev', at: ts('2026-11-10T10:00:00Z'), classification: 'Major', actual_severity: 3, potential_severity: 4, rca_required: true },
  investigation: { by: 'inv', at: ts('2026-11-12T10:00:00Z'), summary: 'The board was not tied off.', rca_id: 'rca1' },
  closure: { by: 'app', at: ts('2026-11-15T10:00:00Z'), note: 'Verified on site' },
  acknowledgements: [{ user_id: 'rev', acknowledged_at: '2026-11-11T08:00:00.000Z' }],
  history: HISTORY, ...over,
});
const input = (over: Partial<IncidentPdfInput> = {}, rep: Record<string, any> = {}): IncidentPdfInput => ({
  report: report(rep), orgName: 'EGO Designs', projectName: 'Tower A', people, now: NOW, format: fmt, generatedBy: 'Ada Admin',
  actions: [{ number: 'ACT-2026-0004', title: 'Replace the scaffold boards', status: 'CLOSED', owner_id: 'inv', due_date: '2026-11-30' }],
  injury: { state: 'ready', injury: INJURY }, ...over,
});
const model = (over: Partial<IncidentPdfInput> = {}, rep: Record<string, any> = {}) => buildIncidentPdfModel(input(over, rep));
const text = (m: ReturnType<typeof buildIncidentPdfModel>) => JSON.stringify(m);
const section = (m: ReturnType<typeof buildIncidentPdfModel>, title: string) => m.sections.find(s => s.title === title);
const facts = (m: ReturnType<typeof buildIncidentPdfModel>, title: string) => Object.fromEntries(((section(m, title)?.blocks.find(b => b.kind === 'facts') as any)?.items ?? []) as Array<[string, string]>);

// ─── the content ──────────────────────────────────────────────────────────

test('pdf: the summary names the report, who and when, with dates in the chosen format', () => {
  const m = model();
  assert.deepEqual([m.number, m.type, m.stage, m.stageKey, m.fileName, m.orgLine], ['INC-2026-0007', 'Lost Time Injury (LTI)', 'Closed', 'closed', 'EviroSafe-INC-2026-0007.pdf', 'EGO Designs · Tower A']);
  assert.deepEqual(facts(m, 'Summary'), {
    'Report number': 'INC-2026-0007', Type: 'Lost Time Injury (LTI)', Stage: 'Closed', Project: 'Tower A', Occurred: '2026-11-10 08:30', Reported: '2026-11-10 09:10 UTC',
    'Reported by': 'Wasim Worker', Location: 'Level 3 east stairwell - Landing', Classification: 'Major', Severity: 'Actual 3 / potential 4 (scale 1 to 5)',
    Investigator: 'Cathy Creator', 'Root cause': 'Equipment Failure',
  });
  assert.equal(m.footer, 'INC-2026-0007  ·  Exported 2026-11-20 09:30 UTC by Ada Admin');
  for (const s of STAGES) assert.equal(model({}, { status: s }).stage, STAGE_LABEL[s], s);
  assert.equal(model({}, { status: 'Open' }).stage, 'Open', 'an unknown status is shown as it is');
});

test('pdf: a closed report has every section, in reading order', () => {
  const m = model();
  assert.deepEqual(m.sections.map(s => s.title), ['Summary', 'The event', 'Injury details', 'Further details', 'Triage', 'Investigation', 'Closure', 'Corrective and preventive actions', 'Workflow history', 'Acknowledged by', 'Evidence']);
  assert.deepEqual(facts(m, 'Triage'), { Classification: 'Major', Severity: 'Actual 3 / potential 4 (scale 1 to 5)', 'Root-cause analysis required': 'Yes', 'Recorded by': 'Rita Reviewer', Recorded: '2026-11-10 10:00 UTC' });
  assert.deepEqual(facts(m, 'Investigation'), { 'Root cause': 'Equipment Failure', 'Root-cause analysis': 'rca1', 'Recorded by': 'Cathy Creator', Recorded: '2026-11-12 10:00 UTC' });
  assert.deepEqual(facts(m, 'Closure'), { 'Closed by': 'Ali Approver', Closed: '2026-11-15 10:00 UTC' });
  assert.deepEqual(facts(m, 'Further details'), { 'Potential consequence': 'Fall from height', 'Coaching given': 'No', Tags: 'a, b' }, 'empty values and nested objects are left out');
  const event = section(m, 'The event')!.blocks.filter(b => b.kind === 'text').map((b: any) => b.text);
  assert.deepEqual(event, ['A scaffold board slipped while it was being carried up.', 'Area cordoned off.', 'Wet stairs.', 'Severity 3 x likelihood 2']);
  // a young report has only what it has
  const draft = model({ actions: undefined, injury: undefined }, { status: 'draft', triage: undefined, investigation: undefined, closure: undefined, acknowledgements: [], evidence_urls: [], history: [HISTORY[0]], root_cause: undefined, classification: undefined, investigator_id: undefined });
  assert.deepEqual(draft.sections.map(s => s.title), ['Summary', 'The event', 'Further details', 'Workflow history']);
});

test('pdf: injury details are in the file only for someone who was allowed to read them', () => {
  const ready = model();
  assert.equal(ready.confidential, true);
  assert.deepEqual(facts(ready, 'Injury details'), { 'Injured person': 'Omar Test', Designation: 'Rigger', 'Nature of injury': 'Sprain', 'Body part affected': 'Ankle', 'Treatment given': 'Ice pack' });
  // refused by the database, or not loaded: no values anywhere, and the file says why
  for (const state of ['restricted', 'error'] as const) {
    const m = model({ injury: { state } });
    assert.equal(m.confidential, false, state);
    for (const v of Object.values(INJURY)) assert.ok(!text(m).includes(v), `${state}: "${v}" must not be in the file`);
    const note = (section(m, 'Injury details')!.blocks[0] as any).text as string;
    assert.match(note, state === 'restricted' ? /restricted to HSE staff, the reporter and the investigator/ : /could not be loaded/);
  }
  // even if data is attached to a state that must not carry any, it is not printed
  for (const state of ['restricted', 'error', 'none', 'loading'] as const) {
    const m = model({ injury: { state, injury: INJURY } as any });
    for (const v of Object.values(INJURY)) assert.ok(!text(m).includes(v), `${state} with data attached: "${v}" must not be in the file`);
  }
  for (const state of ['none', 'loading'] as const) assert.equal(section(model({ injury: { state } }), 'Injury details'), undefined, state);
  assert.equal(section(model({ injury: undefined }), 'Injury details'), undefined);
  // a report with no injury section says nothing about injuries, whatever was asked
  for (const state of ['restricted', 'error', 'none'] as const) assert.equal(section(model({ injury: { state } }, { type: 'Near Miss' }), 'Injury details'), undefined, state);
  assert.equal(model({ injury: { state: 'restricted' } }, { type: 'Near Miss' }).confidential, false);
});

test('pdf: an older report that still carries its injury details inside it shows them once, and never in the other details', () => {
  const old = { details: { ...INJURY, potential_consequence: 'Fall' } };
  const m = model({ injury: { state: 'none' } }, old);
  assert.equal(m.confidential, true);
  assert.deepEqual(facts(m, 'Injury details'), { 'Injured person': 'Omar Test', Designation: 'Rigger', 'Nature of injury': 'Sprain', 'Body part affected': 'Ankle', 'Treatment given': 'Ice pack' });
  assert.deepEqual(facts(m, 'Further details'), { 'Potential consequence': 'Fall' }, 'the injury fields are not repeated');
  // for a person who may not read the private document, the injury keys in the report's own details are still never "other details"
  for (const k of PRIVATE_DETAIL_KEYS) assert.ok(!Object.keys(facts(model({ injury: { state: 'restricted' } }, { details: { [k]: 'x' } }), 'Further details')).length, k);
  // the wizard's names read the same way
  const wiz = model({ injury: { state: 'ready', injury: { injured_person: 'Lena', injury_type: 'Cut', body_part: 'Hand' } } });
  assert.deepEqual(facts(wiz, 'Injury details'), { 'Injured person': 'Lena', 'Nature of injury': 'Cut', 'Body part affected': 'Hand' });
});

test('pdf: text the built-in fonts cannot draw is shown as "?", counted, and said so; Latin accents and typography survive', () => {
  const m = model({}, { description: 'Worker said: \u201Cthe board slipped\u201D \u2013 caf\u00E9 near the stairs. \u0627\u0646\u0632\u0644\u0642\u062A \u0627\u0644\u0644\u0648\u062D\u0629' });
  const happened = (section(m, 'The event')!.blocks.find(b => b.kind === 'text') as any).text as string;
  assert.ok(happened.startsWith('Worker said: "the board slipped" - caf\u00E9 near the stairs. '), happened);
  assert.match(happened, /\?{4,}/);
  assert.ok(m.replaced >= 12);
  assert.ok(m.notices.some(n => /in a script this PDF cannot show \(such as Arabic\) appear as "\?"\. The full text is in the app\./.test(n)));
  assert.deepEqual(model().notices, [], 'a plain report has nothing to warn about');
});

test('pdf: the workflow history is complete, in order, with overrides flagged and changes named', () => {
  const rows = (section(model(), 'Workflow history')!.blocks[0] as any).rows as string[][];
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map(r => r[2]), ['Reported', 'Take for review', 'Classify and assign investigator', 'Change investigator', 'Complete investigation', 'Close incident']);
  assert.deepEqual(rows[0], ['2026-11-10 09:10 UTC', 'Wasim Worker (worker)', 'Reported', 'Submitted', '']);
  assert.deepEqual(rows[1].slice(3), ['Submitted > Under review', '']);
  assert.equal(rows[3][1], 'Ali Approver (hse manager)', 'a missing name is taken from the people list');
  assert.equal(rows[3][4], 'Moved to nights | investigator id: Cathy Creator > Wasim Worker');
  assert.equal(rows[5][4], 'Closed | OVERRIDE: Sole HSE person on site');
  assert.equal(rows[5][3], 'Pending closure > Closed'.replace('Pending closure', STAGE_LABEL.pending_closure));
  // odd entries still read
  const odd = (section(model({}, { history: [E({ action: 'brand_new_step', timestamp: 'not a date', user_name: '', user_id: 'x', role: '' }), E({ action: 'upgrade', timestamp: Date.UTC(2026, 0, 2, 3, 4) })] }), 'Workflow history')!.blocks[0] as any).rows as string[][];
  assert.deepEqual(odd.map(r => [r[0], r[1], r[2]]), [['', 'x', 'Brand new step'], ['2026-01-02 03:04 UTC', 'Wasim Worker (worker)', 'Upgraded from the old system']]);
});

test('pdf: an older report with no number or history says so and falls back to what it recorded', () => {
  const old = model({ actions: undefined, injury: { state: 'none' } }, { number: undefined, history: undefined, status: 'submitted', type: 'Near Miss', triage: undefined, investigation: undefined, closure: undefined,
    audit_trail: [{ user_id: 'w', timestamp: '2026-01-05T06:00:00.000Z', action: 'Report Created' }, { user_id: 'nobody', timestamp: '2026-01-06T06:00:00.000Z', action: 'Reviewed' }] });
  assert.equal(old.number, ''); assert.equal(old.fileName, 'EviroSafe-abc123.pdf');
  assert.equal(facts(old, 'Summary')['Report number'], 'Not numbered (older report)');
  assert.deepEqual(old.notices, ['This report was made before incident numbers were introduced.']);
  assert.equal(old.footer.startsWith('Incident report  ·  Exported'), true);
  const rows = (section(old, 'Activity recorded')!.blocks[0] as any).rows as string[][];
  assert.deepEqual(rows.map(r => [r[0], r[1], r[2]]), [['2026-01-05 06:00 UTC', 'Wasim Worker', 'Report Created'], ['2026-01-06 06:00 UTC', 'nobody', 'Reviewed']]);
  assert.equal(section(old, 'Workflow history'), undefined);
});

test('pdf: the actions table shows owner and status in words, says when there are none, and is left out when not asked for', () => {
  const rows = (m: any) => (section(m, 'Corrective and preventive actions')!.blocks[0] as any);
  assert.deepEqual(rows(model()).rows, [['ACT-2026-0004', 'Replace the scaffold boards', 'Cathy Creator', '2026-11-30', 'Closed (verified)']]);
  const none = rows(model({ actions: [] }));
  assert.deepEqual(none.rows, []); assert.equal(none.empty, 'No actions are linked to this report.');
  assert.equal(section(model({ actions: undefined }), 'Corrective and preventive actions'), undefined);
  assert.equal(rows(model({ actions: [{ title: 'x', status: 'WEIRD', owner_id: 'unknown-id' }] })).rows[0][4], 'WEIRD');
});

test('pdf: evidence is a count, never the links', () => {
  const m = model();
  assert.deepEqual((section(m, 'Evidence')!.blocks[0] as any).text, '2 files are attached to this report in the app (not reproduced here).');
  assert.ok(!text(m).includes('http'), 'no link of any kind is in the file');
  assert.equal((section(model({}, { evidence_urls: ['u'] }), 'Evidence')!.blocks[0] as any).text, '1 file is attached to this report in the app (not reproduced here).');
  assert.equal(section(model({}, { evidence_urls: [] }), 'Evidence'), undefined);
});

test('pdf: odd or missing data never prints "undefined", "null" or "[object Object]"', () => {
  const odd = [
    {}, { location: 'Level 2' }, { location: undefined }, { location: { text: '', specific_area: 5 } }, { details: 'text' }, { details: { a: { b: 1 }, c: [1, 2], d: null } },
    { history: [{}] }, { history: [null as any] }.history ? { history: [{ action: 5 }] } : {}, { triage: { by: 'x' } }, { investigation: {} }, { closure: {} }, { acknowledgements: [{}] },
    { occurred_at: 5 }, { occurred_at: { seconds: 1 } }, { risk_pre_control: { severity: 1 } }, { reporter_id: null }, { status: undefined }, { type: undefined }, { description: undefined },
  ];
  for (const o of odd) {
    const m = buildIncidentPdfModel({ report: { id: 'x', ...o }, orgName: 'Org', now: NOW, format: fmt });
    assert.ok(!/undefined|null|\[object Object\]/.test(text(m).replace(/"kind":"[a-z]+"/g, '')), `${JSON.stringify(o)} -> ${text(m).slice(0, 200)}`);
  }
});

test('pdf: times, names of files and the odd inputs of the small helpers', () => {
  const ms = Date.UTC(2026, 0, 2, 3, 4, 5);
  assert.equal(msOf(ms), ms); assert.equal(msOf('2026-01-02T03:04:05.000Z'), ms); assert.equal(msOf({ toMillis: () => ms }), ms); assert.equal(msOf({ seconds: ms / 1000, nanoseconds: 5_000_000 }), ms + 5);
  for (const bad of [null, undefined, '', 'nope', NaN, {}, [], { toMillis: () => { throw new Error('x'); } }, { toMillis: () => NaN }]) assert.equal(msOf(bad), null, String(bad));
  assert.equal(incidentPdfFileName({ number: 'INC-2026-0007' }), 'EviroSafe-INC-2026-0007.pdf');
  assert.equal(incidentPdfFileName({ id: 'rep_1760000000000' }), 'EviroSafe-rep_1760000000000.pdf');
  assert.equal(incidentPdfFileName({ id: '../../etc/passwd' }), 'EviroSafe-etc-passwd.pdf', 'no path in a file name');
  assert.equal(incidentPdfFileName({}), 'EviroSafe-incident.pdf'); assert.equal(incidentPdfFileName({ id: '///' }), 'EviroSafe-incident.pdf');
  // the default time format is the computer's own, as YYYY-MM-DD HH:MM
  const m = buildIncidentPdfModel({ report: report(), orgName: 'Org', now: new Date(2026, 5, 7, 8, 9).getTime() });
  assert.ok(m.footer.includes('Exported 2026-06-07 08:09'));
});

// ─── the drawing ──────────────────────────────────────────────────────────

/** jsPDF that remembers everything drawn as text, with where. (jsPDF attaches its methods to each instance, so the spy wraps the one it is given.) */
function spy() {
  const calls: Array<{ text: string; x: number; y: number; page: number }> = [];
  function Spy(this: any, opts: any) {
    const d: any = new (jsPDF as any)(opts);
    const draw = d.text.bind(d);
    d.text = (t: any, x: number, y: number, ...rest: any[]) => {
      for (const line of Array.isArray(t) ? t : [t]) calls.push({ text: String(line), x, y, page: d.getCurrentPageInfo().pageNumber });
      return draw(t, x, y, ...rest);
    };
    return d;
  }
  return { Spy: Spy as any, calls };
}
const pages = (doc: any) => doc.getNumberOfPages() as number;

test('pdf drawing: a real PDF, with the number, the stage, and a footer with its page number on every page', () => {
  const { Spy, calls } = spy();
  const { doc, model: m } = buildIncidentPdf(Spy, input());
  const bytes = new Uint8Array(doc.output('arraybuffer'));
  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), '%PDF');
  assert.ok(bytes.length > 3000);
  const all = calls.map(c => c.text);
  for (const needle of ['INCIDENT REPORT', 'INC-2026-0007', 'Lost Time Injury (LTI)', 'STAGE: CLOSED', 'EGO Designs · Tower A', m.footer]) assert.ok(all.includes(needle), needle);
  const n = pages(doc);
  for (let p = 1; p <= n; p++) assert.ok(calls.some(c => c.page === p && c.text === `Page ${p} of ${n}`), `page ${p} of ${n} has its number`);
  assert.ok(all.some(t => t.includes('Omar Test')) && all.includes('CONFIDENTIAL: contains personal injury information'), 'a file with injury details is marked confidential');
  assert.ok(Buffer.from(bytes).toString('latin1').includes('/Title (Incident report INC-2026-0007)'), 'the file carries its title');
});

test('pdf drawing: a file without injury details is not marked confidential and does not contain them', () => {
  const { Spy, calls } = spy();
  buildIncidentPdf(Spy, input({ injury: { state: 'restricted' } }));
  const all = calls.map(c => c.text).join('\n');
  assert.ok(!all.includes('CONFIDENTIAL')); for (const v of Object.values(INJURY)) assert.ok(!all.includes(v), v);
  assert.ok(all.includes('restricted to HSE staff'));
});

test('pdf drawing: a long report runs onto more pages, every page keeps its footer, and nothing is drawn into the footer', () => {
  const long = Array.from({ length: 90 }, (_, i) => E({ action: i === 0 ? 'create' : 'add_note', note: `Note number ${i} about the progress of the investigation on site.`, timestamp: new Date(Date.UTC(2026, 10, 10, 9, i)).toISOString() }));
  const { Spy, calls } = spy();
  const { doc } = buildIncidentPdf(Spy, input({}, { history: long, description: 'The board slipped. '.repeat(400), actions: undefined }));
  const n = pages(doc);
  assert.ok(n >= 4, `${n} pages`);
  for (let p = 1; p <= n; p++) {
    assert.ok(calls.some(c => c.page === p && c.text === `Page ${p} of ${n}`), `footer on page ${p}`);
    if (p > 1) assert.ok(calls.some(c => c.page === p && /\(continued\)$/.test(c.text)), `page ${p} says it continues`);
  }
  const footerTexts = new Set([`Page`, 'CONFIDENTIAL']);
  for (const c of calls) if (![...footerTexts].some(f => c.text.startsWith(f)) && !c.text.includes('Exported')) assert.ok(c.y < 283, `"${c.text.slice(0, 30)}" at ${c.y} on page ${c.page} runs into the footer`);
  // a table split across pages repeats its header
  const headers = calls.filter(c => c.text === 'WHEN');
  assert.ok(headers.length >= 2, 'the history table repeats its header on the next page');
});

test('pdf drawing: every stage and a bare report draw without failing', () => {
  for (const s of STAGES) assert.ok(pages(buildIncidentPdf(jsPDF as any, input({}, { status: s })).doc) >= 1, s);
  const bare = buildIncidentPdf(jsPDF as any, { report: { id: 'x' }, orgName: 'Org', now: NOW });
  assert.ok(pages(bare.doc) === 1);
  assert.doesNotThrow(() => bare.doc.output('arraybuffer'));
});

// ─── the screen uses it ───────────────────────────────────────────────────

test('guard: the report screen exports with the new PDF, and reads injury details only for people allowed to', () => {
  const src = readFileSync(resolve(process.cwd(), 'src/components/ReportDetailModal.tsx'), 'utf8');
  assert.ok(src.includes('downloadIncidentPdf(') && !src.includes('exportReportToPdf'), 'the old export is not used');
  const check = src.indexOf('canSeeInjury(report as any, activeUser as any) ? await readInjuryDetails(report.id)');
  assert.ok(check > -1, 'the private document is read only after checking that this person may');
  assert.match(src, /\{ state: 'restricted' as const \}/, 'a person who may not read it gets the "restricted" note');
});
