// The one-off upgrade of old reports: the plan (dry run), the document it builds, that every upgrade is accepted by the
// generated rules while forged ones are refused, that an upgraded report then works like any other, the transaction
// that upgrades one report, and the command-line flow (scripts/upgrade-incidents-lib.mjs) against the in-memory database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { Ts, type Op, type World } from './helpers/rulesSim';
import { fake, doc as fakeDoc, runTransaction } from './helpers/fakeFirestore';
import { mk } from './helpers/ptwFixtures';
import { DAY, H, MIN, P, T0, actor, newWorld, resolver, stepReport, type Clock, type Person } from './helpers/incidentFixtures';
import { buildUpgrade, idTime, planUpgrade, sortKeyOf } from '../src/lib/incidents/migrate';
import { HISTORY_KEYS, STAGES, UPGRADE_KEYS, UPGRADE_ROLES } from '../src/lib/incidents/model';
import { counterDocId } from '../src/lib/shared/counters';
import { applyUpdate } from '../src/lib/shared/writes';
// @ts-ignore (plain .mjs, no types)
import { describeSignInError, looksLikeEmail, parseArgs, runUpgrade, upgradeTransaction, utcYear } from '../scripts/upgrade-incidents-lib.mjs';

const lib = { planUpgrade, buildUpgrade, counterDocId, UPGRADE_ROLES };
const MS0 = Date.UTC(2026, 0, 5, 6, 0, 0); // when the first old report was made

/**
 * An old report as the previous system stored it: the id is rep_ plus the time in milliseconds (and is also a field),
 * an audit_trail instead of a history, no number, no creation time. Later reports "happened" EARLIER, on purpose, so
 * a test can tell the order they were made from the order the events happened.
 */
const old = (i: number, over: Record<string, unknown> = {}): { id: string; data: Record<string, any> } => {
  const id = `rep_${MS0 + i * 90 * MIN}`;
  return {
    id,
    data: {
      id, org_id: 'org1', project_id: 'proj', reporter_id: P.worker.id, type: i % 3 === 0 ? 'Incident' : 'Near Miss', status: 'submitted',
      occurred_at: new Date(MS0 - (i + 1) * DAY).toISOString().slice(0, 16),
      location: { text: `Level ${i}`, specific_area: '' }, description: `Old report number ${i}`,
      risk_pre_control: { severity: 2, likelihood: 2 }, work_related: true, impacted_party: [], immediate_actions: 'Area cordoned off',
      further_corrective_action_required: false, evidence_urls: [], details: { potential_consequence: 'Fall' },
      distribution: { user_ids: [], additional_recipients: [], send_alert_on_submit: true, notify_on_update: true },
      capa: [], acknowledgements: i === 1 ? [{ user_id: P.reviewer.id, acknowledged_at: '2026-01-06T10:00:00.000Z' }] : [],
      audit_trail: [{ user_id: P.worker.id, timestamp: new Date(MS0 + i * 90 * MIN).toISOString(), action: 'Report Created' }],
      ...over,
    },
  };
};

// ─── the plan ─────────────────────────────────────────────────────────────

test('plan: what is upgraded, what is skipped and why, and what the person should know', () => {
  const reports = [
    old(0).data,
    old(1, { status: 'under_review' }).data,
    old(2, { status: 'closed' }).data,
    { ...old(3).data, number: 'INC-2026-0099' },
    old(4, { status: 'under_investigation' }).data,
    old(5, { history: [{ action: 'something' }] }).data,
    old(6, { project_id: '' }).data,
    old(7, { reporter_id: undefined }).data,
    old(8, { stage_times: { submitted: 'x' }, updated_at: 'y' }).data,
    old(9, { history: [] }).data,
    { status: 'submitted', org_id: 'org1' },
  ];
  const plan = planUpgrade(reports);
  assert.deepEqual(plan.toUpgrade.map(c => c.id), [0, 1, 2, 6, 7, 8, 9].map(i => old(i).id), 'oldest report first; an empty history is nothing to lose');
  assert.equal(plan.alreadyUpgraded, 1, 'a report that has a number is left alone');
  assert.deepEqual(plan.skipped.map(s => s.ref), [`reports/${old(4).id}`, `reports/${old(5).id}`, 'reports/?']);
  assert.match(plan.skipped[0].reason, /status "under_investigation" is not one the new system knows/);
  assert.match(plan.skipped[1].reason, /already has a "history" field/, 'a history that exists would be replaced: never silently');
  assert.equal(plan.skipped[2].reason, 'no id');
  assert.deepEqual(plan.warnings.map(w => `${w.ref.slice(8)}: ${w.warning.split(':')[0]}`), [
    `${old(6).id}: has no project`,
    `${old(7).id}: has no reporter recorded`,
    `${old(8).id}: has its own "stage_times", which the upgrade replaces`,
    `${old(8).id}: has its own "updated_at", which the upgrade replaces`,
  ]);
  assert.deepEqual(plan.toUpgrade.map(c => c.noProject), [false, false, false, true, false, false, false]);
  assert.deepEqual(plan.toUpgrade.map(c => c.status), ['submitted', 'under_review', 'closed', 'submitted', 'submitted', 'submitted', 'submitted']);
});

test('plan: every status the new system knows can be upgraded; an unknown one is skipped, not guessed', () => {
  for (const status of STAGES) assert.equal(planUpgrade([old(0, { status }).data]).toUpgrade.length, 1, status);
  for (const status of ['Open', 'under_investigation', 'pending_action', '', undefined, 3]) assert.equal(planUpgrade([old(0, { status }).data]).toUpgrade.length, 0, String(status));
});

test('plan: the numbering follows when each report was MADE, not when the event happened', () => {
  // ids run forward in time, occurred_at runs backward: the ids decide
  const shuffled = [3, 1, 0, 2].map(i => old(i).data);
  assert.deepEqual(planUpgrade(shuffled).toUpgrade.map(c => c.id), [0, 1, 2, 3].map(i => old(i).id));
  // a stored creation time beats the id
  const late = old(0, { created_at: '2026-03-01T00:00:00.000Z' }).data;
  assert.deepEqual(planUpgrade([late, old(1).data]).toUpgrade.map(c => c.id), [old(1).id, late.id]);
  // no usable id: the reported time, then the time of the event; no time at all goes last; ties break by id
  const seeded = (id: string, over: Record<string, unknown>) => ({ ...old(0).data, id, ...over });
  const plan = planUpgrade([
    seeded('z_none', { occurred_at: undefined }),
    seeded('b_occ', { occurred_at: '2026-02-01T08:00' }),
    seeded('a_rep', { reported_at: '2026-01-15T08:00:00.000Z' }),
    seeded('a_none', { occurred_at: undefined }),
    seeded('c_occ', { occurred_at: '2026-01-20T08:00' }),
  ]);
  assert.deepEqual(plan.toUpgrade.map(c => c.id), ['a_rep', 'c_occ', 'b_occ', 'a_none', 'z_none']);
});

test('plan: the order never depends on the time zone of the computer', () => {
  assert.equal(idTime('rep_1760000000000'), '2025-10-09T08:53:20.000Z');
  assert.equal(sortKeyOf({ id: 'rep_1760000000000' }), '2025-10-09T08:53:20.000Z');
  for (const bad of ['rep_1', 'rep_17600000000000000', 'rep_abc', 'report_1760000000000', '1760000000000', '', 'rep_']) assert.equal(idTime(bad), '', bad);
  assert.equal(sortKeyOf({ id: 'x', created_at: 'C', reported_at: 'R', occurred_at: 'O' }), 'C');
  assert.equal(sortKeyOf({ id: 'x', reported_at: 'R', occurred_at: 'O' }), 'R');
  assert.equal(sortKeyOf({ id: 'x', occurred_at: 'O' }), 'O');
  assert.equal(sortKeyOf({ id: 'x', created_at: { seconds: 1 }, occurred_at: 'O' }), 'O', 'a timestamp object is not a usable string');
});

// ─── the document it builds ───────────────────────────────────────────────

test('buildUpgrade: only the new fields, a one-entry history that says what happened, and the counter', () => {
  const who = { id: 'oadm', name: 'Olga Org', role: 'ORG_ADMIN' };
  const b = buildUpgrade({ status: 'under_review' }, { orgId: 'org1', importer: who, year: 2026, n: 7, now: T0 });
  assert.deepEqual(Object.keys(b.update).sort(), [...UPGRADE_KEYS].sort(), 'exactly the fields the rules allow an upgrade to add');
  assert.equal(b.update.number, 'INC-2026-0007');
  assert.equal(b.update.report_year, 2026);
  assert.equal(b.update.upgraded, true);
  const h = (b.update.history as any[]);
  assert.equal(h.length, 1);
  assert.deepEqual(Object.keys(h[0]).filter(k => !(HISTORY_KEYS as readonly string[]).includes(k)), [], 'only keys the rules accept in a history entry');
  assert.deepEqual(h[0], { action: 'upgrade', from: 'under_review', stage: 'under_review', user_id: 'oadm', user_name: 'Olga Org', role: 'ORG_ADMIN', timestamp: new Date(T0).toISOString(), note: h[0].note });
  assert.match(h[0].note, /Upgraded from the old incident system/);
  assert.deepEqual(b.update.stage_times, { under_review: { __sentinel: 'serverTimestamp' } }, 'the database stamps the time, not the computer');
  assert.deepEqual(b.update.last_transition_at, { __sentinel: 'serverTimestamp' });
  assert.deepEqual(b.update.updated_at, { __sentinel: 'serverTimestamp' });
  assert.deepEqual(b.counter, { org_id: 'org1', year: 2026, value: 7 });
  // the name falls back to the id when the person has none
  assert.equal((buildUpgrade({ status: 'closed' }, { orgId: 'o', importer: { id: 'x1', name: '', role: 'ADMIN' }, year: 2026, n: 1, now: T0 }).update.history as any[])[0].user_name, 'x1');
});

// ─── the generated rules judge every upgrade ──────────────────────────────

/** The two writes of an upgrade (counter bump and report), as the transaction makes them, with a hook to forge them. */
function upgradeOps(w: World, who: Person, id: string, now: number, mut: (after: any, counter: any) => void = () => {}, year = utcYear(now), orgId = who.org): Op[] {
  const before = w.docs[`/reports/${id}`];
  const counterPath = `/counters/inc_${orgId}_${year}`;
  const existing = w.docs[counterPath];
  const n = (existing ? existing.value : 0) + 1;
  const built = buildUpgrade({ status: before.status }, { orgId, importer: actor(who), year, n, now });
  const after: any = applyUpdate(before, built.update, resolver(now));
  const counter: any = { ...built.counter };
  mut(after, counter);
  return [
    existing ? { kind: 'update', path: counterPath, data: { ...existing, ...counter } } : { kind: 'set', path: counterPath, data: counter },
    { kind: 'update', path: `/reports/${id}`, data: after },
  ];
}
const worldWith = (...reports: Array<{ id: string; data: Record<string, any> }>) => {
  const w = newWorld();
  for (const r of reports) w.seed(`/reports/${r.id}`, structuredClone(r.data));
  return w;
};

test('rules: an upgrade is accepted for an administrator and keeps every old field exactly as it was', () => {
  const r = old(1, { status: 'under_review' });
  for (const who of [P.orgAdmin, P.admin]) {
    const w = worldWith(r);
    const before = structuredClone(w.docs[`/reports/${r.id}`]);
    const res = w.commit(who.uid, upgradeOps(w, who, r.id, T0), T0);
    assert.ok(res.ok === true, `${who.role}: ${res.ok === false ? res.why : ''}`);
    const after = w.docs[`/reports/${r.id}`];
    for (const [k, v] of Object.entries(before)) assert.deepEqual(after[k], v, `${who.role}: old field ${k} must not change`);
    assert.deepEqual(Object.keys(after).filter(k => !(k in before)).sort(), ['history', 'last_transition_at', 'number', 'report_year', 'stage_times', 'updated_at', 'upgraded']);
    assert.equal(after.number, 'INC-2026-0001');
    assert.ok(after.updated_at instanceof Ts && after.stage_times.under_review instanceof Ts, 'times are the database time');
    assert.equal(w.docs['/counters/inc_org1_2026'].value, 1);
  }
});

test('rules: every stage can be upgraded, an unknown status cannot', () => {
  for (const status of STAGES) {
    const r = old(0, { status });
    const w = worldWith(r);
    const res = w.commit(P.orgAdmin.uid, upgradeOps(w, P.orgAdmin, r.id, T0), T0);
    assert.ok(res.ok === true, `${status}: ${res.ok === false ? res.why : ''}`);
  }
  for (const status of ['under_investigation', 'Open']) {
    const r = old(0, { status });
    const w = worldWith(r);
    assert.ok(w.commit(P.orgAdmin.uid, upgradeOps(w, P.orgAdmin, r.id, T0), T0).ok === false, `${status} is refused by the database too`);
  }
});

test('rules: forged upgrades are refused', () => {
  const r = old(1);
  const attempt = (who: Person, mut?: (a: any, c: any) => void, o: { year?: number; now?: number; org?: string } = {}) => {
    const w = worldWith(r);
    const now = o.now ?? T0;
    return w.commit(who.uid, upgradeOps(w, who, r.id, now, mut, o.year, o.org), now);
  };
  assert.ok(attempt(P.orgAdmin).ok === true, 'control');
  for (const who of [P.approver, P.reviewer, P.creator, P.worker, P.viewer, P.outsider, P.otherProj]) assert.ok(attempt(who).ok === false, `${who.role} cannot upgrade`);
  // an administrator of ANOTHER organisation
  const stranger = mk('oadm2', 'ORG_ADMIN', 'org2');
  const w2 = worldWith(r);
  w2.pointer(stranger.uid, { docId: stranger.id, org_id: stranger.org, role: stranger.role, project_ids: stranger.projects });
  assert.ok(w2.commit(stranger.uid, upgradeOps(w2, stranger, r.id, T0, undefined, undefined, 'org1'), T0).ok === false, 'an administrator of another organisation');

  const bad: Array<[string, (a: any, c: any) => void]> = [
    ['also changing the description', a => { a.description = 'edited'; }],
    ['also changing the reporter', a => { a.reporter_id = 'someone-else'; }],
    ['also changing the status', a => { a.status = 'closed'; a.history[0].stage = 'closed'; a.history[0].from = 'closed'; a.stage_times = { closed: a.stage_times.submitted }; }],
    ['removing the old audit trail', a => { delete a.audit_trail; }],
    ['emptying the old acknowledgements', a => { a.acknowledgements = []; }],
    ['not marked upgraded', a => { a.upgraded = false; }],
    ['a number of the wrong year', a => { a.report_year = 2025; a.number = 'INC-2025-0001'; }],
    ['a number that is not a number', a => { a.number = 'INC-1'; }],
    ['a number that does not match its year', a => { a.number = 'INC-2025-0001'; }],
    ['history says create', a => { a.history[0].action = 'create'; }],
    ['history by someone else', a => { a.history[0].user_id = 'x'; }],
    ['history that claims another stage', a => { a.history[0].stage = 'closed'; }],
    ['two history entries', a => { a.history.push(a.history[0]); }],
    ['no history', a => { delete a.history; }],
    ['a client clock for the update time', a => { a.updated_at = new Ts(T0 - DAY); }],
    ['a client clock for the stage time', a => { a.stage_times = { submitted: new Ts(T0 - H) }; }],
    ['a stage time for another stage', a => { a.stage_times = { closed: a.stage_times.submitted }; }],
    ['an unknown extra field', a => { a.extra = 1; }],
    ['the counter not bumped', (_a, c) => { c.value = 5; }],
    ['the counter of another year', (_a, c) => { c.year = 2025; }],
  ];
  for (const [what, mut] of bad) assert.ok(attempt(P.orgAdmin, mut).ok === false, what);
  assert.ok(attempt(P.orgAdmin, undefined, { year: 2025 }).ok === false, 'last year as the report year');
  assert.ok(attempt(P.orgAdmin, undefined, { year: 2027 }).ok === false, 'next year as the report year');

  // an upgrade without taking its number from the counter
  const w3 = worldWith(r);
  const lone = upgradeOps(w3, P.orgAdmin, r.id, T0)[1];
  assert.ok(w3.commit(P.orgAdmin.uid, [lone], T0).ok === false, 'no counter write at all');

  // a report that already has a number cannot be upgraded again: the second write is judged as a workflow step
  const w4 = worldWith(r);
  assert.ok(w4.commit(P.orgAdmin.uid, upgradeOps(w4, P.orgAdmin, r.id, T0), T0).ok === true);
  const again = upgradeOps(w4, P.orgAdmin, r.id, T0 + MIN);
  assert.ok(w4.commit(P.orgAdmin.uid, again, T0 + MIN).ok === false, 'a second upgrade of the same report');
  assert.equal(w4.docs['/counters/inc_org1_2026'].value, 1, 'a refused upgrade consumed no number');
});

test('after the upgrade the report works like any other: the workflow runs, and what was there is kept', () => {
  const r = old(1); // has an old acknowledgement
  const w = worldWith(r);
  const clk: Clock = { now: T0 };
  // before: nobody can move it
  assert.equal(stepReport(w, P.reviewer, r.id, 'start_review', clk).engine.ok, false, 'an old report is read-only');
  assert.ok(w.commit(P.orgAdmin.uid, upgradeOps(w, P.orgAdmin, r.id, T0), T0).ok === true);
  clk.now += 10 * MIN;
  const step = (who: Person, id: string, s: Parameters<typeof stepReport>[3], o: Parameters<typeof stepReport>[5] = {}) => {
    clk.now += 10 * MIN;
    const res = stepReport(w, who, id, s, clk, o);
    assert.ok(res.commit && res.commit.ok === true, `${s}: ${res.commit ? (res.commit as any).why : (res.engine as any).reason}`);
  };
  step(P.reviewer, r.id, 'start_review');
  step(P.reviewer, r.id, 'assign_investigation', { fields: { classification: 'Moderate', actual_severity: 2, potential_severity: 3, investigator_id: P.creator.id } });
  step(P.creator, r.id, 'complete_investigation', { note: 'The board was not tied off; the carrier lost grip.' });
  step(P.approver, r.id, 'close');
  const after = w.docs[`/reports/${r.id}`];
  assert.equal(after.status, 'closed');
  assert.deepEqual(after.history.map((h: any) => h.action), ['upgrade', 'start_review', 'assign_investigation', 'complete_investigation', 'close']);
  assert.deepEqual(after.acknowledgements, [{ user_id: P.reviewer.id, acknowledged_at: '2026-01-06T10:00:00.000Z' }], 'the old acknowledgement is still there');
  assert.equal(after.audit_trail.length, 1, 'the old audit trail is still there');
  // another person can acknowledge it, after the old one
  step(P.creator, r.id, 'acknowledge');
  assert.deepEqual(w.docs[`/reports/${r.id}`].acknowledgements.map((a: any) => a.user_id), [P.reviewer.id, P.creator.id]);
  // an old CLOSED report can be reopened by an approver, and by nobody else
  const c = old(2, { status: 'closed' });
  const w2 = worldWith(c);
  assert.ok(w2.commit(P.orgAdmin.uid, upgradeOps(w2, P.orgAdmin, c.id, T0), T0).ok === true);
  assert.equal(stepReport(w2, P.worker, c.id, 'reopen', clk).commit, null, 'a worker cannot reopen');
  const reopened = stepReport(w2, P.approver, c.id, 'reopen', clk);
  assert.ok(reopened.commit && reopened.commit.ok === true);
  assert.equal(w2.docs[`/reports/${c.id}`].status, 'investigation');
});

// ─── upgrading one report: the transaction ────────────────────────────────

const adapt = (tx: any) => ({
  get: async (path: string) => { const s = await tx.get(fakeDoc(null, ...path.split('/'))); return s.exists() ? s.data() : null; },
  set: (path: string, data: any) => { tx.set(fakeDoc(null, ...path.split('/')), data); },
  update: (path: string, data: any) => { tx.update(fakeDoc(null, ...path.split('/')), data); },
});
const importer = { id: P.orgAdmin.id, name: 'Olga Org', role: 'ORG_ADMIN' };
const upgradeOne = (w: World, who: Person, c: any, now = T0, orgId = 'org1') => {
  fake.world = w; fake.uid = who.uid; fake.serverNow = now;
  return runTransaction(null, tx => upgradeTransaction(adapt(tx), lib, c, { orgId, importer, year: utcYear(now), now }));
};
const candidate = (r: { id: string; data: Record<string, any> }) => planUpgrade([r.data]).toUpgrade[0];

test('transaction: upgrades one report and takes its number in the same step', async () => {
  const [a, b] = [old(0), old(1)];
  const w = worldWith(a, b);
  const r1: any = await upgradeOne(w, P.orgAdmin, candidate(a));
  assert.deepEqual(r1, { result: 'upgraded', number: 'INC-2026-0001' });
  const r2: any = await upgradeOne(w, P.orgAdmin, candidate(b), T0 + 1000);
  assert.deepEqual(r2, { result: 'upgraded', number: 'INC-2026-0002' });
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 2);
  assert.equal(w.docs[`/reports/${a.id}`].upgraded, true);
});

test('transaction: it looks again before writing, so a report that changed since the plan is handled', async () => {
  const [a, b, c, d] = [old(0), old(1), old(2), old(3)];
  const w = worldWith(a, b, c, d);
  const [ca, cb, cc, cd] = [a, b, c, d].map(candidate);
  assert.equal((await upgradeOne(w, P.orgAdmin, ca) as any).result, 'upgraded');
  // someone else upgraded it between the plan and now
  const again: any = await upgradeOne(w, P.orgAdmin, ca, T0 + 1000);
  assert.deepEqual(again, { result: 'exists', number: 'INC-2026-0001' });
  // it was deleted
  delete w.docs[`/reports/${b.id}`];
  assert.deepEqual(await upgradeOne(w, P.orgAdmin, cb, T0 + 2000), { result: 'gone' });
  // it got a status the new system does not know, or a history
  w.docs[`/reports/${c.id}`] = { ...w.docs[`/reports/${c.id}`], status: 'Open' };
  const s1: any = await upgradeOne(w, P.orgAdmin, cc, T0 + 3000);
  assert.equal(s1.result, 'skipped'); assert.match(s1.reason, /not one the new system knows/);
  w.docs[`/reports/${d.id}`] = { ...w.docs[`/reports/${d.id}`], history: [{ action: 'x' }] };
  const s2: any = await upgradeOne(w, P.orgAdmin, cd, T0 + 4000);
  assert.equal(s2.result, 'skipped'); assert.match(s2.reason, /history/);
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 1, 'only the one real upgrade consumed a number');
});

test('transaction: a refusal by the database surfaces as an error and consumes no number', async () => {
  const a = old(0);
  const w = worldWith(a);
  await assert.rejects(() => upgradeOne(w, P.approver, candidate(a)), (e: any) => e.code === 'permission-denied');
  assert.equal(w.docs['/counters/inc_org1_2026'], undefined);
  assert.equal(w.docs[`/reports/${a.id}`].number, undefined);
});

// ─── the command-line flow, against the in-memory database ────────────────

function makeIo(w: World, who: Person, o: { confirm?: boolean; failFor?: Set<string> } = {}) {
  const logs: string[] = [];
  const asked: string[] = [];
  const io = {
    log: (m: string) => { logs.push(m); },
    getPointer: async (uid: string) => { const p = w.docs[`/users_by_uid/${uid}`]; return p ? { docId: p.docId, org_id: p.org_id, role: p.role, name: 'Test Admin' } : null; },
    readReports: async (orgId: string) =>
      Object.entries(w.docs).filter(([k, d]) => k.startsWith('/reports/') && (d as any).org_id === orgId).map(([k, d]) => ({ ...(d as object), id: k.split('/')[2] })),
    getCounter: async (orgId: string, year: number) => w.docs[`/counters/inc_${orgId}_${year}`]?.value ?? 0,
    upgradeOne: async (c: any, x: any) => {
      if (o.failFor?.has(c.ref)) throw Object.assign(new Error('simulated failure'), { code: 'unavailable' });
      fake.world = w; fake.uid = who.uid; fake.serverNow = x.now;
      return runTransaction(null, tx => upgradeTransaction(adapt(tx), lib, c, x));
    },
    confirm: async (text: string) => { asked.push(text); return o.confirm ?? true; },
  };
  return { io, logs, asked, text: () => logs.join('\n') };
}

/** Time that moves one second at every look, like a real clock would. */
const ticking = (start = T0) => { const c = { now: start - 1000 }; return () => (c.now += 1000); };

const oldWorld = (n = 7) => worldWith(...Array.from({ length: n }, (_, i) => old(i)));
const run = (w: World, who: Person, argv: string[], o: Parameters<typeof makeIo>[2] & { clock?: () => number } = {}) => {
  const h = makeIo(w, who, o);
  return runUpgrade({ args: parseArgs(argv), uid: who.uid, email: 'admin@example.test', io: h.io, lib, clock: o.clock ?? ticking() }).then((r: any) => ({ r, ...h }));
};
const numbered = (w: World) => Object.entries(w.docs).filter(([k, d]) => k.startsWith('/reports/') && (d as any).number).map(([, d]) => (d as any).number as string).sort();
const nums = (year: number, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `INC-${year}-${String(from + i).padStart(4, '0')}`);
const EMAIL = ['--email', 'admin@example.test'];

test('upgrade command: argument parsing', () => {
  assert.deepEqual(parseArgs(['--email', 'a@b.c']).errors, []);
  const a = parseArgs(['--email', 'a@b.c', '--apply', '--yes', '--org', 'org9', '--limit', '5']);
  assert.deepEqual([a.email, a.apply, a.yes, a.org, a.limit], ['a@b.c', true, true, 'org9', 5]);
  assert.equal(parseArgs([]).apply, false, 'a dry run unless --apply is given');
  for (const bad of [['--nope'], ['--limit', '0'], ['--limit', '1.5'], ['--limit'], ['--email'], ['--org'], ['--default-project']]) assert.equal(parseArgs(bad).errors.length, 1, bad.join(' '));
});

test('upgrade command: a placeholder left in the email is caught before anything is asked or read', () => {
  for (const bad of ['YOUR_ADMIN_EMAIL', '<admin login>', 'name@', '@company.com', 'a b@c.d', 'plain']) {
    const errs = parseArgs(['--email', bad]).errors;
    assert.equal(errs.length, 1, bad);
    assert.match(errs[0], /is not an email address/);
  }
  for (const good of ['a@b.co', 'first.last@company.com', 'x+tag@sub.domain.org']) assert.deepEqual(parseArgs(['--email', good]).errors, [], good);
  assert.ok(looksLikeEmail('name@company.com') && !looksLikeEmail('') && !looksLikeEmail(undefined));
});

test('upgrade command: sign-in errors are explained in plain words', () => {
  assert.match(describeSignInError('auth/invalid-email'), /not a valid email/);
  for (const c of ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found']) assert.match(describeSignInError(c), /email or the password is wrong/);
  assert.match(describeSignInError('auth/too-many-requests'), /Wait a few minutes/);
  assert.match(describeSignInError('auth/user-disabled'), /disabled/);
  assert.match(describeSignInError('auth/network-request-failed'), /internet/);
  assert.match(describeSignInError('auth/weird'), /auth\/weird/);
  assert.match(describeSignInError(undefined), /unknown error/);
});

test('upgrade command: the default is a dry run that writes nothing and says what it would do', async () => {
  const w = oldWorld();
  w.seed('/reports/rep_9999999999990', { ...old(8).data, id: 'rep_9999999999990', project_id: '' });
  const before = JSON.stringify(w.docs);
  const { r, text } = await run(w, P.orgAdmin, EMAIL);
  assert.equal(r.exitCode, 0);
  assert.equal(JSON.stringify(w.docs), before, 'nothing was written');
  const out = text();
  assert.match(out, /MODE: DRY RUN/);
  assert.match(out, /reports: 8/);
  assert.match(out, /Old reports to upgrade \.+ 8/);
  assert.match(out, /Already upgraded \(skipped\) \.+ 0/);
  assert.match(out, /Without a project \.+ 1 +\(only administrators will see them\)/);
  assert.match(out, /INC-2026-0001 to INC-2026-0008, oldest report first/);
  assert.match(out, /Things to know \(1\)/);
  assert.match(out, /Nothing was written\. To upgrade these, run the same command again with --apply\./);
});

test('upgrade command: --apply asks first, then upgrades everything once, oldest first, and a second run adds nothing', async () => {
  const w = oldWorld();
  const declined = await run(w, P.orgAdmin, [...EMAIL, '--apply'], { confirm: false });
  assert.equal(declined.r.exitCode, 0); assert.equal(numbered(w).length, 0);
  assert.match(declined.text(), /Cancelled\. Nothing was written\./);
  assert.match(declined.asked[0], /upgrades 7 report\(s\) in place/);
  assert.match(declined.asked[0], /Type UPGRADE to continue/);

  const first = await run(w, P.orgAdmin, [...EMAIL, '--apply']);
  assert.equal(first.r.upgraded, 7); assert.equal(first.r.failed.length, 0); assert.equal(first.r.exitCode, 0);
  assert.deepEqual(numbered(w), nums(2026, 1, 7));
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 7);
  assert.match(first.text(), /Done\. Upgraded 7, already upgraded 0, no longer there 0, no longer eligible 0, failed 0\./);
  assert.match(first.text(), /Numbers issued: INC-2026-0001 to INC-2026-0007\./);
  assert.match(first.text(), /Nothing else in the old reports was changed\./);
  // the numbers follow the order the reports were made, although the events happened in the opposite order
  for (let i = 0; i < 7; i++) assert.equal(w.docs[`/reports/${old(i).id}`].number, `INC-2026-${String(i + 1).padStart(4, '0')}`, `report ${i}`);

  const second = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes']);
  assert.equal(second.r.upgraded, 0); assert.deepEqual(numbered(w), nums(2026, 1, 7));
  assert.match(second.text(), /Already upgraded \(skipped\) \.+ 7/);
  assert.match(second.text(), /Nothing to upgrade\./);
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 7, 'no number was consumed by the second run');
});

test('upgrade command: --limit tries a few first, and the next run resumes with the numbering unbroken', async () => {
  const w = oldWorld();
  const few = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes', '--limit', '3']);
  assert.equal(few.r.upgraded, 3);
  assert.match(few.text(), /only the first 3 of 7/);
  assert.deepEqual(numbered(w), nums(2026, 1, 3));
  const rest = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes']);
  assert.equal(rest.r.upgraded, 4);
  assert.match(rest.text(), /INC-2026-0004 to INC-2026-0007/);
  assert.deepEqual(numbered(w), nums(2026, 1, 7));
  // the first three were the three OLDEST reports
  for (let i = 0; i < 7; i++) assert.equal(w.docs[`/reports/${old(i).id}`].number, nums(2026, 1, 7)[i]);
});

test('upgrade command: only administrators of that organisation can run it', async () => {
  for (const who of [P.approver, P.reviewer, P.creator, P.worker, P.viewer]) {
    const w = oldWorld();
    const { r, text } = await run(w, who, [...EMAIL, '--apply', '--yes']);
    assert.equal(r.exitCode, 1, who.role);
    assert.match(text(), /cannot run the upgrade/);
    assert.equal(numbered(w).length, 0);
  }
  const w = oldWorld();
  const other = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes', '--org', 'org2']);
  assert.equal(other.r.exitCode, 1); assert.match(other.text(), /only upgrade your own organisation/);
  const unknown = makeIo(w, P.orgAdmin);
  const none = await runUpgrade({ args: parseArgs([]), uid: 'nobody', email: 'x', io: unknown.io, lib });
  assert.equal(none.exitCode, 1); assert.match(unknown.text(), /has no user record/);
  // the platform administrator may name the organisation, including another one
  const ok = await run(oldWorld(), P.admin, [...EMAIL, '--apply', '--yes', '--org', 'org1']);
  assert.equal(ok.r.upgraded, 7);
  const w2 = newWorld();
  for (let i = 0; i < 3; i++) w2.seed(`/reports/${old(i).id}`, { ...structuredClone(old(i).data), org_id: 'org2' });
  const abroad = await run(w2, P.admin, [...EMAIL, '--apply', '--yes', '--org', 'org2']);
  assert.equal(abroad.r.upgraded, 3);
  assert.equal(w2.docs['/counters/inc_org2_2026'].value, 3, 'numbered in the organisation of the reports');
});

test('upgrade command: failures are reported, stop after three in a row, and the next run finishes the job', async () => {
  const w = oldWorld();
  const refs = planUpgrade([...Array.from({ length: 7 }, (_, i) => old(i).data)]).toUpgrade.map(c => c.ref);
  const bad = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes'], { failFor: new Set(refs.slice(0, 3)) });
  assert.equal(bad.r.exitCode, 1); assert.equal(bad.r.failed.length, 3);
  assert.match(bad.text(), /Three failures in a row: stopping/);
  assert.equal(numbered(w).length, 0);
  // one failure in the middle does not stop the rest
  const w2 = oldWorld();
  const one = await run(w2, P.orgAdmin, [...EMAIL, '--apply', '--yes'], { failFor: new Set([refs[2]]) });
  assert.equal(one.r.upgraded, 6); assert.equal(one.r.failed.length, 1); assert.equal(one.r.exitCode, 1);
  assert.match(one.text(), /Run the command again to retry the failed ones/);
  const retry = await run(w2, P.orgAdmin, [...EMAIL, '--apply', '--yes']);
  assert.equal(retry.r.upgraded, 1); assert.equal(retry.r.failed.length, 0);
  assert.deepEqual(numbered(w2), nums(2026, 1, 7), 'no number was skipped or reused');
  // the one that failed first got the LAST number: it was upgraded last. Numbers never repeat, and every old report has one.
  assert.equal(new Set(numbered(w2)).size, 7);
});

test('upgrade command: a report that changed since the plan is skipped when the transaction looks again', async () => {
  const w = oldWorld(2);
  // an old report with a status the database will not upgrade, but which the plan thinks it can: simulate a stale plan
  const h = makeIo(w, P.orgAdmin);
  const stale = { ...h.io, readReports: async () => [{ ...old(0).data, id: old(0).id }, { ...old(1).data, id: old(1).id }] };
  w.docs[`/reports/${old(1).id}`] = { ...w.docs[`/reports/${old(1).id}`], status: 'Open' };
  const r: any = await runUpgrade({ args: parseArgs([...EMAIL, '--apply', '--yes']), uid: P.orgAdmin.uid, email: 'e@x.co', io: stale, lib, clock: ticking() });
  assert.equal(r.upgraded, 1);
  assert.equal(r.skipped, 1, 'the report that changed under the plan is skipped when the transaction looks again');
  assert.match(h.text(), /SKIPPED reports\/rep_\d+: status "Open" is not one the new system knows/);
  assert.equal(r.exitCode, 0);
});

test('upgrade command: a run that crosses midnight UTC on 31 December numbers the later reports in the new year', async () => {
  const w = oldWorld(4);
  // looks: 1 the plan (23:59:57), then one per report: 23:59:58, 23:59:59, 00:00:00, 00:00:01
  const clock = ticking(Date.UTC(2026, 11, 31, 23, 59, 57));
  const { r, text } = await run(w, P.orgAdmin, [...EMAIL, '--apply', '--yes'], { clock });
  assert.equal(r.failed.length, 0, 'the rules compare the report year with the UTC year at the moment of writing');
  assert.equal(r.upgraded, 4);
  assert.deepEqual(numbered(w), [...nums(2026, 1, 2), ...nums(2027, 1, 2)]);
  for (const [k, d] of Object.entries(w.docs)) if (k.startsWith('/reports/')) assert.equal(Number(d.number.slice(4, 8)), d.report_year, `${k}: the number carries its own year`);
  assert.equal(w.docs['/counters/inc_org1_2026'].value, 2);
  assert.equal(w.docs['/counters/inc_org1_2027'].value, 2);
  assert.match(text(), /Numbers issued: INC-2026-0001 to INC-2027-0002\./);
});

test('upgrade command: reports with nothing to upgrade, and reports of other organisations, are left alone', async () => {
  const w = newWorld();
  w.seed('/reports/new1', { org_id: 'org1', number: 'INC-2026-0001', status: 'submitted', project_id: 'proj' });
  w.seed(`/reports/${old(0).id}`, { ...structuredClone(old(0).data), org_id: 'org2' });
  const dry = await run(w, P.orgAdmin, [...EMAIL]);
  assert.match(dry.text(), /reports: 1\b/);
  assert.match(dry.text(), /Old reports to upgrade \.+ 0/);
  assert.match(dry.text(), /Already upgraded \(skipped\) \.+ 1/);
  assert.match(dry.text(), /Nothing to upgrade\./);
  const applied = await run(w, P.orgAdmin, [...EMAIL, '--apply']);
  assert.equal(applied.asked.length, 0, 'nothing to do: no confirmation is asked for');
  assert.equal(w.docs[`/reports/${old(0).id}`].number, undefined, 'another organisation was not touched');
});

test('upgrade command: the script file is valid and its help and argument errors need no network', () => {
  const node = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8', cwd: process.cwd(), timeout: 30_000 });
  const script = 'scripts/upgrade-incidents.mjs';
  assert.equal(node('--check', script).status, 0, 'the script has no syntax error');
  assert.equal(node('--check', 'scripts/upgrade-incidents-lib.mjs').status, 0);
  const help = node(script, '--help');
  assert.equal(help.status, 0);
  for (const needle of ['DRY RUN', '--apply', '--limit', '--org', 'UPGRADE', 'YOUR_ADMIN_EMAIL']) assert.ok(help.stdout.includes(needle), `help mentions ${needle}`);
  assert.ok(!help.stdout.includes('@'), 'the help holds no real email address');
  const placeholder = node(script, '--email', 'YOUR_ADMIN_EMAIL');
  assert.equal(placeholder.status, 2); assert.match(placeholder.stderr, /is not an email address/);
  assert.equal(node(script).status, 2, 'no --email');
  assert.equal(node(script, '--email', 'a@b.co', '--limit', '0').status, 2);
});
