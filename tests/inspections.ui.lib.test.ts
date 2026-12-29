// The pure logic behind the inspections screens: which records each tab lists and in what order, the counts, how a score reads,
// and the content the create form sends (which must pass the engine's own validation).
import test from 'node:test';
import assert from 'node:assert/strict';

import { ITEMS, PEOPLE, actorOf } from './helpers/inspectionFixtures';
import { canCreate, validateNewInspection, type InspectionDoc } from '../src/lib/inspections/engine';
import {
  NO_FILTERS, awaitingMe, buildCreateContent, conductorChoices, creatableKinds, filterRecords, itemsFromTemplate, matchesText, safeItemId,
  scoreText, sortRecords, stepNeedsForm, stepProblem, summarize, textOf, type CreateForm, type TemplateLite,
  clearAnswer, editFinding, ownerChoices, removeFinding, saveText, setAnswer, setNote,
} from '../src/lib/inspections/ui';
import { REFUSED, createAutosave, type Draft } from '../src/lib/inspections/autosave';
import { availableSteps } from '../src/lib/inspections/engine';

const TODAY = '2026-11-10';
const conductor = actorOf(PEOPLE.conductor);
const approver = actorOf(PEOPLE.approver);
const base = { org_id: 'org1', project_id: 'proj', kind: 'inspection', items: ITEMS, answers: {}, findings: [], history: [] };
const rec = (id: string, over: Record<string, unknown> = {}): InspectionDoc =>
  ({ ...base, id, number: `INS-2026-000${id.length}${id.slice(-1)}`, title: `Record ${id}`, status: 'scheduled', conductor_id: 'conductor', creator_id: 'planner', due_date: '2026-11-20', ...over }) as unknown as InspectionDoc;
const nameOf = (id?: string) => ({ conductor: 'Site Super', rev: 'Rev Officer' } as Record<string, string>)[id ?? ''] ?? '';
const done = { percent: 66.7 };

const LIST = [
  rec('a1', { status: 'scheduled', due_date: '2026-11-01' }),                                  // overdue, mine
  rec('a2', { status: 'in_progress', due_date: '2026-11-15' }),                                 // mine
  rec('a3', { status: 'scheduled', conductor_id: 'rev', due_date: '2026-11-12', title: 'Crane walk' }), // someone else's
  rec('a4', { status: 'submitted', conductor_id: 'rev', score: done }),                         // waiting for review
  rec('a5', { status: 'closed', conductor_id: 'rev', score: done }),
  rec('a6', { status: 'cancelled', conductor_id: 'rev' }),
  rec('a7', { status: 'scheduled', kind: 'audit', project_id: 'proj2', conductor_id: 'rev', due_date: '2026-11-30', legacy_number: 'AUD-2026-4821', location: { text: 'Main office' } }),
];
const ids = (l: InspectionDoc[]) => l.map(r => r.id);
const run = (f: Partial<typeof NO_FILTERS>, who = conductor) => ids(filterRecords(LIST, { ...NO_FILTERS, ...f }, who, TODAY, nameOf));

test('tabs: awaiting me is my own to-do records, and submitted ones I may close; the others are by stage', () => {
  assert.deepEqual(run({ tab: 'me' }).sort(), ['a1', 'a2', 'a4'], 'my two to-do records, and the submitted one a supervisor may review');
  assert.deepEqual(run({ tab: 'me' }, approver).sort(), ['a4'], 'an approver has no to-do of their own, but the submitted one waits for them');
  assert.deepEqual(run({ tab: 'todo' }).sort(), ['a1', 'a2', 'a3', 'a7']);
  assert.deepEqual(run({ tab: 'review' }), ['a4']);
  assert.deepEqual(run({ tab: 'done' }).sort(), ['a5', 'a6']);
  assert.equal(run({ tab: 'all' }).length, 7);
  assert.equal(awaitingMe(LIST[0], null), false);
  const own = rec('s1', { status: 'submitted', conductor_id: 'conductor' });
  assert.equal(awaitingMe(own, conductor), false, 'the conductor cannot close their own record, so it is not waiting for them');
});

test('filters: kind, project, text (number, title, place, person, old audit number) and overdue', () => {
  assert.deepEqual(run({ tab: 'all', kind: 'audit' }), ['a7']);
  assert.deepEqual(run({ tab: 'all', project: 'proj2' }), ['a7']);
  assert.deepEqual(run({ tab: 'all', q: 'crane' }), ['a3']);
  assert.deepEqual(run({ tab: 'all', q: 'main office' }), ['a7']);
  assert.deepEqual(run({ tab: 'all', q: 'AUD-2026-4821' }), ['a7'], 'the old audit number still finds it');
  assert.deepEqual(run({ tab: 'all', q: 'rev officer' }).sort(), ['a3', 'a4', 'a5', 'a6', 'a7'], 'by the conductor\'s name');
  assert.deepEqual(run({ tab: 'todo', overdueOnly: true }), ['a1']);
  assert.equal(matchesText(LIST[0], '', nameOf), true);
  assert.equal(matchesText(LIST[0], 'nothing like it', nameOf), false);
});

test('order: overdue first, then the to-do by due date, then waiting for review, then finished', () => {
  // a1 is overdue; then the to-do by due date (a3 12 Nov, a2 15 Nov, a7 30 Nov); a4 waits for review; the finished last, newest number first
  assert.deepEqual(ids(sortRecords(LIST, TODAY)), ['a1', 'a3', 'a2', 'a7', 'a4', 'a6', 'a5']);
  assert.deepEqual(ids(sortRecords([rec('b1', { due_date: undefined }), rec('b2', { due_date: '2026-12-01' })], TODAY)), ['b2', 'b1'], 'no due date goes last');
});

test('summary: counts for the chips', () => {
  assert.deepEqual(summarize(LIST, conductor, TODAY), { todo: 4, overdue: 1, review: 1, me: 3, done: 2 });
  assert.deepEqual(summarize([], null, TODAY), { todo: 0, overdue: 0, review: 0, me: 0, done: 0 });
});

test('score: a plain figure when there is one, otherwise "Not scored"; nothing before it exists; no verdict wording', () => {
  assert.equal(scoreText(LIST[4]), '66.7%');
  assert.equal(scoreText(LIST[3]), '66.7%');
  assert.equal(scoreText(rec('c1', { status: 'closed', score: { percent: null } })), 'Not scored');
  assert.equal(scoreText(rec('c2', { status: 'closed' })), 'Not scored');
  assert.equal(scoreText(LIST[1]), '');
  for (const r of LIST) assert.doesNotMatch(scoreText(r), /pass|fail|good|poor|compliant/i);
});

// ─── the create form ──────────────────────────────────────────────────────

const TPL: TemplateLite = {
  id: 't1', title: { en: 'Site walk', ar: 'x' },
  items: [{ id: 'k1', text: { en: 'Housekeeping', ar: 'y' }, category: 'General' }, { id: 'k.2', text: { ar: 'only arabic' } }, { id: 'k1', text: 'duplicate' }, { id: 'k3', text: '   ' }, { id: '', text: 'no id' }],
};
const form = (over: Partial<CreateForm> = {}): CreateForm => ({ kind: 'inspection', title: '  Level 2 walk ', projectId: 'proj', templateId: 't1', dueDate: '2026-11-20', conductorId: 'conductor', location: ' Level 2 ', scope: '', ...over });

test('create content: a copy of the template items, empty optional fields left out, quick checks without a due date or conductor', () => {
  assert.deepEqual(itemsFromTemplate(TPL, 'en'), [{ id: 'k1', text: 'Housekeeping', section: 'General' }, { id: 'k_2', text: 'only arabic' }]);
  assert.deepEqual(itemsFromTemplate(TPL, 'ar').map(i => i.text), ['y', 'only arabic'], 'the reader\'s language first');
  assert.deepEqual(itemsFromTemplate(undefined, 'en'), []);
  const c = buildCreateContent(form(), TPL, 'en');
  assert.deepEqual(c, { kind: 'inspection', title: 'Level 2 walk', project_id: 'proj', items: itemsFromTemplate(TPL, 'en'), template: { id: 't1', title: 'Site walk' }, due_date: '2026-11-20', conductor_id: 'conductor', location: { text: 'Level 2' } });
  const q = buildCreateContent(form({ kind: 'quick', location: '', scope: ' tidy ' }), TPL, 'en');
  assert.deepEqual([q.due_date, q.conductor_id, q.location, q.scope], [undefined, undefined, undefined, 'tidy']);
  assert.equal('template' in buildCreateContent(form({ templateId: '' }), undefined, 'en'), false);
  assert.equal(textOf({ ar: 'a' }, 'en'), 'a');
  assert.equal(textOf(undefined, 'en'), '');
  assert.equal(safeItemId(' a.b/c[d]~e*f` '), 'a_b_c_d__e_f_');
});

test('create content passes the engine\'s own validation for every kind, and its problems are the ones the engine words', () => {
  const people = Object.fromEntries(Object.values(PEOPLE).map(p => [p.id, { role: p.role, org_id: p.org, status: 'active' }]));
  const planner = actorOf(PEOPLE.planner);
  for (const kind of ['inspection', 'audit'] as const) {
    const ok = validateNewInspection(buildCreateContent(form({ kind }), TPL, 'en'), 'scheduled', planner, { people });
    assert.ok(ok.ok === true, ok.ok === false ? ok.problems.join(' ') : '');
  }
  const quick = validateNewInspection(buildCreateContent(form({ kind: 'quick', conductorId: '' }), TPL, 'en'), 'in_progress', actorOf(PEOPLE.worker), { people });
  assert.ok(quick.ok === true, quick.ok === false ? quick.problems.join(' ') : '');
  const empty = validateNewInspection(buildCreateContent(form({ title: '', projectId: '', templateId: '', dueDate: '', conductorId: '' }), undefined, 'en'), 'scheduled', planner, { people });
  assert.ok(empty.ok === false);
  assert.deepEqual((empty as { problems: string[] }).problems, ['Give it a title.', 'A project must be selected.', 'The checklist needs at least one item.', 'Choose the day it is due.', 'Choose who will conduct it.']);
});

test('who can be offered as conductor: active, of a role that can conduct that kind, on the project (or organisation-wide)', () => {
  const users = [
    { id: 'u1', role: 'SUPERVISOR', status: 'active', project_ids: ['proj'] },
    { id: 'u2', role: 'SUPERVISOR', status: 'active', project_ids: ['other'] },
    { id: 'u3', role: 'SUPERVISOR', status: 'inactive', project_ids: ['proj'] },
    { id: 'u4', role: 'CLIENT_VIEWER', status: 'active', project_ids: ['proj'] },
    { id: 'u5', role: 'ORG_ADMIN', status: 'active', project_ids: [] },
    { id: 'u6', role: 'WORKER', status: 'active', project_ids: ['proj'] },
    { id: 'u7', role: 'HSE_OFFICER', project_ids: ['proj'] },
  ];
  assert.deepEqual(conductorChoices('inspection', users, 'proj').map(u => u.id), ['u1', 'u5', 'u7']);
  assert.deepEqual(conductorChoices('audit', users, 'proj').map(u => u.id), ['u1', 'u5', 'u7']);
  assert.deepEqual(conductorChoices('quick', users, 'proj').map(u => u.id), ['u1', 'u5', 'u6', 'u7'], 'a worker may conduct a quick check');
  assert.deepEqual(conductorChoices('inspection', users, '').map(u => u.id), ['u1', 'u2', 'u5', 'u7'], 'no project chosen yet: anyone who could conduct it anywhere');
});

test('who is offered which kinds to create, by role', () => {
  const kindsOf = (p: keyof typeof PEOPLE) => creatableKinds(actorOf(PEOPLE[p]), canCreate);
  assert.deepEqual(kindsOf('conductor'), ['inspection', 'audit', 'quick']);
  assert.deepEqual(kindsOf('approver'), ['inspection', 'audit', 'quick']);
  assert.deepEqual(kindsOf('worker'), ['quick']);
  assert.deepEqual(kindsOf('viewer'), []);
  assert.deepEqual(creatableKinds(null, canCreate), []);
});

// ─── a step that needs a form ─────────────────────────────────────────────

test('steps: which need a form, and what is missing from it in words', () => {
  const doc = rec('s2', { status: 'submitted', conductor_id: 'rev', score: done });
  const by = (id: string, who = approver) => availableSteps(doc, who).find(s => s.id === id)!;
  assert.equal(stepNeedsForm(by('send_back')), true, 'a written note');
  assert.equal(stepNeedsForm(by('close')), by('close').needsNote);
  assert.match(stepProblem(by('send_back'), 'no', '', ''), /at least \d+ characters/);
  assert.equal(stepProblem(by('send_back'), 'Please recheck item two.', '', ''), '');
  const override = availableSteps(rec('s3', { status: 'submitted', conductor_id: 'adm' }), actorOf(PEOPLE.admin)).find(s => s.id === 'close')!;
  assert.equal(override.needsJustification, true, 'an administrator closing their own record must justify it');
  assert.match(stepProblem(override, 'ok then', 'short', ''), /justification of at least 10 characters/);
  assert.equal(stepProblem(override, 'ok then', 'Nobody else is available today.', ''), '');
  const reassign = availableSteps(rec('s4'), approver).find(s => s.id === 'reassign')!;
  assert.equal(stepNeedsForm(reassign), true);
  assert.equal(stepProblem(reassign, 'Covering for leave', '', ''), 'Choose the new conductor.');
  assert.equal(stepProblem(reassign, 'Covering for leave', '', 'rev'), '');
});

// ─── conducting ───────────────────────────────────────────────────────────

const EMPTY: Draft = { answers: {}, findings: [] };
let made = 0;
const fid = () => `f${++made}`;
const tick = () => new Promise(r => setImmediate(r));

test('conducting: fail or partial opens one finding; an untouched one goes when not needed, a written one stays', () => {
  const d = setAnswer(EMPTY, 'i1', 'fail', fid);
  assert.equal(d.findings.length, 1);
  assert.equal(d.findings[0].item_id, 'i1');
  assert.equal(setAnswer(d, 'i1', 'fail', fid), d, 'a double tap changes nothing');
  assert.equal(setAnswer(d, 'i1', 'partial', fid).findings.length, 1);
  assert.equal(setAnswer(d, 'i1', 'pass', fid).findings.length, 0);
  assert.equal(setAnswer(d, 'i1', 'na', fid).findings.length, 0);
  assert.deepEqual(clearAnswer(d, 'i1'), EMPTY);
  const written = editFinding(d, d.findings[0].id, { description: 'Loose cable' });
  assert.equal(setAnswer(written, 'i1', 'pass', fid).findings.length, 1, 'what was written is never dropped silently');
  assert.equal(clearAnswer(written, 'i1').findings.length, 1);
  assert.equal(setNote(d, 'i1', 'by the door').answers.i1.note, 'by the door');
  assert.equal(setNote(EMPTY, 'i1', 'x'), EMPTY, 'no note without an answer');
});

test('conducting: a finding with an action is locked; only active staff who can see the project can own one', () => {
  const d: Draft = { answers: {}, findings: [{ id: 'f1', description: 'x', risk: 'Low', owner_id: 'a', due_date: '2026-12-01', action_id: 'a1', action_ref: 'ACT-1' }] };
  assert.equal(editFinding(d, 'f1', { description: 'changed' }).findings[0].description, 'x');
  assert.equal(removeFinding(d, 'f1').findings.length, 1);
  const people = [
    { id: 'a', role: 'WORKER', project_ids: ['p'] }, { id: 'b', role: 'WORKER', project_ids: ['q'] }, { id: 'c', role: 'CLIENT_VIEWER', project_ids: ['p'] },
    { id: 'd', role: 'SUPERVISOR', status: 'suspended', project_ids: ['p'] }, { id: 'e', role: 'ADMIN' },
  ];
  assert.deepEqual(ownerChoices(people, 'p').map(u => u.id), ['a', 'e']);
});

test('conducting: the save line never claims more than is true', () => {
  assert.equal(saveText('sending', '', true, true), 'Saved on this device, not on the server yet.');
  assert.match(saveText('sending', '', false, true), /Not saved yet/);
  assert.match(saveText('sending', '', false, false), /cannot keep answers/);
  assert.match(saveText('typing', '', true, false), /kept on this device/);
  assert.equal(saveText('saved', '', false, true), 'Saved.');
  assert.equal(saveText('idle', '', true, true), '');
  assert.match(saveText('failed', 'No.', true, false), /offline.*Not saved: No\./i);
});

function writes() {
  const calls: Array<{ next: Draft; base: Draft | null }> = [];
  const acks: Array<(ok: boolean) => void> = [];
  const write = (next: Draft, base: Draft | null) => {
    calls.push({ next, base });
    return { ok: true as const, changed: true, synced: new Promise<boolean>(r => acks.push(r)) };
  };
  return { calls, acks, write };
}

test('autosave: a tap is written at once; typed text waits, and flush writes it once', () => {
  const w = writes();
  const s = createAutosave(EMPTY, w.write, () => {}, 60_000);
  s.edit(d => setAnswer(d, 'i1', 'pass', fid));
  assert.equal(w.calls.length, 1);
  s.edit(d => setNote(d, 'i1', 'a'), true);
  s.edit(d => setNote(d, 'i1', 'ab'), true);
  assert.equal(w.calls.length, 1);
  assert.equal(s.view().state, 'typing');
  s.flush();
  s.flush();
  assert.equal(w.calls.length, 2);
  assert.equal(w.calls[1].next.answers.i1.note, 'ab');
});

test('autosave: each write is compared with what this screen last wrote, so a quick change back is not lost', () => {
  const w = writes();
  const s = createAutosave(EMPTY, w.write, () => {});
  s.edit(d => setAnswer(d, 'i1', 'pass', fid));
  s.edit(d => setAnswer(d, 'i1', 'na', fid));
  assert.equal(w.calls[0].base, EMPTY);
  assert.equal(w.calls[1].base, w.calls[0].next);
});

test('autosave: saved only when the server has every write; a refusal is shown', async () => {
  const w = writes();
  const s = createAutosave(EMPTY, w.write, () => {});
  s.edit(d => setAnswer(d, 'i1', 'pass', fid));
  s.edit(d => setAnswer(d, 'i2', 'pass', fid));
  w.acks[0](true);
  await tick();
  assert.equal(s.view().state, 'sending');
  w.acks[1](true);
  await tick();
  assert.equal(s.view().state, 'saved');
  s.edit(d => setAnswer(d, 'i3', 'pass', fid));
  w.acks[2](false);
  await tick();
  assert.equal(s.view().state, 'failed');
  assert.equal(s.view().problem, REFUSED);
  s.edit(d => setAnswer(d, 'i3', 'na', fid));
  assert.equal(w.calls[3].base, null, 'the database rolled back, so compare with the live copy');
  const refused = createAutosave(EMPTY, () => ({ ok: false, reason: 'Only the conductor can record answers.' }), () => {});
  refused.edit(d => setAnswer(d, 'i1', 'pass', fid));
  assert.deepEqual([refused.view().state, refused.view().problem], ['failed', 'Only the conductor can record answers.']);
});

test('conducting: at the finding limit no more are added, so answers keep saving', () => {
  const full: Draft = { answers: {}, findings: Array.from({ length: 100 }, (_, i) => ({ id: `x${i}`, description: '', risk: '', owner_id: '', due_date: '' })) };
  assert.equal(setAnswer(full, 'i1', 'fail', fid).findings.length, 100);
});

test("a worker's submitted quick check is waiting for a reviewer, not for the worker", () => {
  const q: any = { id: 'q1', kind: 'quick', status: 'submitted', number: 'CHK-2026-0001', conductor_id: 'w1', items: [], answers: {}, findings: [] };
  assert.equal(awaitingMe(q, { id: 's1', name: 's', role: 'SUPERVISOR' }), true);
  assert.equal(awaitingMe(q, { id: 'w1', name: 'w', role: 'WORKER' }), false);
  assert.equal(awaitingMe(q, { id: 'w2', name: 'w', role: 'WORKER' }), false);
});
