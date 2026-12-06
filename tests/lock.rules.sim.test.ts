// The interim role lock on inspections, audits, checklist templates, checklist runs, man-hours and the activity log, run
// through the in-repo Firestore rules interpreter against the REAL text of firestore.rules (not a copy):
// reading is proved unchanged; writing is proved to need a role (every role x collection x create / change /
// delete against the role lists); the writes the screens really make still go through; forged writes are refused.
// These six collections have hand-written rules, not generated ones. Phase 2 replaces the inspection, audit and checklist ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { World, type Op } from './helpers/rulesSim';
import { rules } from './helpers/ptwFixtures';
import { STAFF, REVIEWERS, APPROVERS } from '../src/lib/shared/roles';

const REAL = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
const COLLS = ['inspections', 'audits', 'checklist_templates', 'checklist_runs', 'man_hours_entries', 'audit_logs'] as const;
type Coll = (typeof COLLS)[number];
/** The ones whose documents carry a project_id (audits, templates and log entries do not). */
const PROJECT_SCOPED: readonly Coll[] = ['inspections', 'checklist_runs', 'man_hours_entries'];

// ─── reading the real text ─────────────────────────────────────────────────

/** Every `match /<coll>/{docId} { ... }` block in the file: where it starts and what is inside the braces. */
function blocksOf(text: string, coll: string): Array<{ at: number; body: string }> {
  const out: Array<{ at: number; body: string }> = [];
  const re = new RegExp(`match /${coll}/\\{docId\\}\\s*\\{`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let depth = 1;
    let i = m.index + m[0].length;
    const from = i;
    while (i < text.length && depth > 0) { const c = text[i++]; if (c === '{') depth++; else if (c === '}') depth--; }
    out.push({ at: m.index, body: text.slice(from, i - 1) });
  }
  return out;
}

/** The character ranges of the generated sections (npm run gen:rules rewrites everything inside them). */
function generatedRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /\/\/ >>> (\w+):/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = text.indexOf(`// <<< ${m[1]}`, m.index);
    assert.ok(end > 0, `the generated section ${m[1]} has no end marker`);
    out.push([m.index, end]);
  }
  return out;
}

type Allow = { ops: string[]; expr: string };
function parseMatch(coll: string): { path: string; allows: Allow[] } {
  const found = blocksOf(REAL, coll);
  assert.equal(found.length, 1, `${coll}: expected one match block in firestore.rules, found ${found.length}`);
  const allows: Allow[] = [];
  for (const stmt of found[0].body.replace(/\/\/[^\n]*/g, '').split(';')) {
    if (!stmt.trim()) continue;
    const m = /^\s*allow\s+([a-z, ]+?)\s*:\s*if\s+([\s\S]+?)\s*$/.exec(stmt);
    assert.ok(m, `${coll}: cannot read the statement "${stmt.trim()}"`);
    const ops: string[] = [];
    for (const o of (m as RegExpExecArray)[1].split(',').map(s => s.trim())) {
      if (o === 'write') ops.push('create', 'update', 'delete'); else ops.push(o);
    }
    allows.push({ ops, expr: (m as RegExpExecArray)[2].replace(/\s+/g, ' ') });
  }
  return { path: `/${coll}/{docId}`, allows };
}
const MATCHES = COLLS.map(parseMatch);
const exprOf = (coll: Coll, op: string) => MATCHES.find(m => m.path === `/${coll}/{docId}`)!.allows.find(a => a.ops.includes(op))?.expr;

// The helpers at the top of firestore.rules are hand-written, so the interpreter does not have them. This is a copy of
// them (isOrgScoped without its exists() guard) and the first test fails if the real text ever differs.
const LEGACY_HELPERS = `
    function myOrgId() { return myPointer().org_id; }
    function myRole() { return myPointer().role; }
    function myProjectIds() { return myPointer().get('project_ids', []); }
    function isProjectRestricted() { return !(myRole() in ['ADMIN', 'ORG_ADMIN']); }
    function isOrgScoped(data) { return isSignedIn() && (myRole() == 'ADMIN' || data.org_id == myOrgId()); }
    function isAccessible(data) {
      return isOrgScoped(data) &&
        (!isProjectRestricted() ||
         !('project_id' in data) ||
         data.project_id in myProjectIds());
    }`;

// ─── people, documents, writes ─────────────────────────────────────────────

/** Every role the app has, plus one the organisation could define itself. All are members of org1 and project `proj`. */
const ROLES = ['ADMIN', 'ORG_ADMIN', 'HSE_MANAGER', 'HSE_OFFICER', 'SUPERVISOR', 'INSPECTOR', 'WORKER', 'CUSTOM_SITE_LEAD', 'CLIENT_VIEWER', 'SAFETY_COORDINATOR'];
const uidOf = (role: string) => `uid-${role}`;

function newWorld(): World {
  const w = new World(rules.functions + LEGACY_HELPERS, [...rules.matches, ...MATCHES]);
  for (const role of ROLES) w.pointer(uidOf(role), { docId: `u-${role}`, org_id: 'org1', role, project_ids: ['proj'] });
  w.pointer('uid-otherOrg', { docId: 'u-otherOrg', org_id: 'org2', role: 'HSE_MANAGER', project_ids: ['proj'] });
  w.pointer('uid-otherProj', { docId: 'u-otherProj', org_id: 'org1', role: 'SUPERVISOR', project_ids: ['proj2'] });
  return w;
}

const home = (coll: Coll, over: Record<string, any> = {}): Record<string, any> =>
  PROJECT_SCOPED.includes(coll) ? { org_id: 'org1', project_id: 'proj', status: 'Ongoing', ...over } : { org_id: 'org1', name: 'x', ...over };
const pathOf = (coll: Coll, id = 'a') => `/${coll}/${id}`;
const create = (coll: Coll, data: Record<string, any> = home(coll), id = 'new'): Op => ({ kind: 'set', path: pathOf(coll, id), data });
const change = (coll: Coll, data: Record<string, any>, id = 'a'): Op => ({ kind: 'update', path: pathOf(coll, id), data });
const remove = (coll: Coll, id = 'a'): Op => ({ kind: 'delete', path: pathOf(coll, id) });
const withDoc = (w: World, coll: Coll, data: Record<string, any> = home(coll), id = 'a') => { w.seed(pathOf(coll, id), data); return w; };

/** Would the database accept this one write from this person? The database is left as it was. */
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

test('firestore.rules: one hand-written block for each of the six collections, and the helpers are the ones these tests copy', () => {
  const ranges = generatedRanges(REAL);
  for (const coll of COLLS) {
    const found = blocksOf(REAL, coll);
    assert.equal(found.length, 1, `${coll}: expected one match block, found ${found.length} (a second block would be ORed with the first)`);
    assert.ok(!ranges.some(([a, b]) => found[0].at > a && found[0].at < b), `${coll}: this block sits inside a generated section, where npm run gen:rules would erase it`);
  }
  const norm = (t: string) => t.replace(/\s+/g, '');
  const body = (text: string, name: string) => new RegExp(`function ${name}\\([^)]*\\) \\{[^}]*\\}`).exec(text)?.[0] ?? '';
  for (const name of ['isAccessible', 'isProjectRestricted']) {
    assert.notEqual(body(REAL, name), '', `${name} is missing from firestore.rules`);
    assert.equal(norm(body(REAL, name)), norm(body(LEGACY_HELPERS, name)), `${name} in firestore.rules no longer matches the copy in this test`);
  }
  assert.ok(norm(REAL).includes(norm("(myRole() == 'ADMIN' || data.org_id == myOrgId())")), 'isOrgScoped changed');
});

// ─── reading is exactly as it was ──────────────────────────────────────────

const OLD_READ: Record<Coll, string> = {
  inspections: 'isAccessible(resource.data)', checklist_runs: 'isAccessible(resource.data)', man_hours_entries: 'isAccessible(resource.data)',
  audits: 'isOrgScoped(resource.data)', checklist_templates: 'isOrgScoped(resource.data)', audit_logs: 'isOrgScoped(resource.data)',
};

test('reading is exactly as it was: the people of the organisation, and of the project where the document has one', () => {
  const w = newWorld();
  for (const coll of COLLS) {
    assert.equal(exprOf(coll, 'read'), OLD_READ[coll], `${coll}: the read rule changed`);
    withDoc(w, coll);
    for (const role of ROLES) assert.equal(w.canRead(uidOf(role), pathOf(coll), 0), true, `${coll}: ${role} of the organisation and project`);
    assert.equal(w.canRead('uid-otherOrg', pathOf(coll), 0), false, `${coll}: another organisation`);
    // Audits, templates and log entries carry no project_id, so a supervisor of another project still reads them (a known limit).
    assert.equal(w.canRead('uid-otherProj', pathOf(coll), 0), !PROJECT_SCOPED.includes(coll), `${coll}: a supervisor of another project`);
    assert.equal(w.canRead(null, pathOf(coll), 0), false, `${coll}: signed out`);
    assert.equal(w.canRead('uid-nobody', pathOf(coll), 0), false, `${coll}: signed in but no pointer yet`);
  }
});

// ─── writing needs a role ──────────────────────────────────────────────────

const LOG_WRITERS = ROLES; // any member of the organisation writes a log entry
const ALLOWED: Record<Coll, { create: readonly string[]; change: readonly string[]; remove: readonly string[] }> = {
  inspections:         { create: REVIEWERS,  change: REVIEWERS, remove: APPROVERS },
  audits:              { create: REVIEWERS,  change: REVIEWERS, remove: APPROVERS },
  checklist_templates: { create: REVIEWERS,  change: REVIEWERS, remove: APPROVERS },
  checklist_runs:      { create: STAFF,      change: [],        remove: APPROVERS },
  man_hours_entries:   { create: REVIEWERS,  change: REVIEWERS, remove: APPROVERS },
  audit_logs:          { create: LOG_WRITERS, change: [],       remove: [] },
};

test('who may write: every role x every collection x create / change / delete equals the role lists', () => {
  let checked = 0;
  for (const coll of COLLS) {
    const w = withDoc(newWorld(), coll);
    for (const role of ROLES) {
      const u = uidOf(role);
      const got = {
        create: accepts(w, u, create(coll)),
        change: accepts(w, u, change(coll, home(coll, { status: 'changed' }))),
        remove: accepts(w, u, remove(coll)),
      };
      for (const k of ['create', 'change', 'remove'] as const) {
        assert.equal(got[k], ALLOWED[coll][k].includes(role), `${coll}: ${k} by ${role}`);
        checked++;
      }
    }
  }
  assert.equal(checked, COLLS.length * ROLES.length * 3);
});

test('in plain words, independent of the role lists', () => {
  const w = newWorld();
  for (const coll of COLLS) withDoc(w, coll);
  const records = ['inspections', 'audits', 'checklist_templates', 'checklist_runs', 'man_hours_entries'] as const;

  // A read-only client viewer, and a role the organisation made up, write no record at all.
  for (const who of ['CLIENT_VIEWER', 'SAFETY_COORDINATOR']) for (const coll of records) {
    assert.equal(accepts(w, uidOf(who), create(coll)), false, `${who} creating in ${coll}`);
    assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), false, `${who} changing in ${coll}`);
    assert.equal(accepts(w, uidOf(who), remove(coll)), false, `${who} deleting in ${coll}`);
  }
  // A worker runs a checklist but does not conduct an inspection, write an audit, edit a template or log hours.
  assert.equal(accepts(w, uidOf('WORKER'), create('checklist_runs')), true, 'a worker runs a checklist');
  for (const coll of ['inspections', 'audits', 'checklist_templates', 'man_hours_entries'] as const) assert.equal(accepts(w, uidOf('WORKER'), create(coll)), false, `a worker creating in ${coll}`);
  // A supervisor and an inspector conduct and change inspections; neither deletes one.
  for (const who of ['SUPERVISOR', 'INSPECTOR']) {
    assert.equal(accepts(w, uidOf(who), create('inspections')), true, `${who} creates an inspection`);
    assert.equal(accepts(w, uidOf(who), change('inspections', home('inspections', { status: 'Completed' }))), true, `${who} saves an inspection`);
    assert.equal(accepts(w, uidOf(who), remove('inspections')), false, `${who} deletes an inspection`);
  }
  // An HSE manager and the administrators delete one.
  for (const who of ['HSE_MANAGER', 'ORG_ADMIN', 'ADMIN']) assert.equal(accepts(w, uidOf(who), remove('inspections')), true, `${who} deletes an inspection`);
  // A finished checklist run is a record: nobody rewrites it.
  for (const role of ROLES) assert.equal(accepts(w, uidOf(role), change('checklist_runs', home('checklist_runs', { status: 'edited' }))), false, `${role} rewriting a run`);
  // Nobody, the platform administrator included, changes or deletes a log entry; everybody of the organisation may add one.
  for (const role of ROLES) {
    assert.equal(accepts(w, uidOf(role), change('audit_logs', home('audit_logs', { name: 'edited' }))), false, `${role} editing a log entry`);
    assert.equal(accepts(w, uidOf(role), remove('audit_logs')), false, `${role} deleting a log entry`);
    assert.equal(accepts(w, uidOf(role), create('audit_logs')), true, `${role} adding a log entry`);
  }
});

// ─── scope ─────────────────────────────────────────────────────────────────

test('scope: another organisation cannot write here, and an update cannot move a document to another organisation or project', () => {
  for (const coll of COLLS) {
    const w = withDoc(newWorld(), coll);
    // A manager of ANOTHER organisation: not into this one, not into its documents, not out of them.
    assert.equal(accepts(w, 'uid-otherOrg', create(coll, home(coll, { org_id: 'org1' }))), false, `${coll}: creating a document tagged with someone else's organisation`);
    assert.equal(accepts(w, 'uid-otherOrg', change(coll, home(coll, { status: 'x' }))), false, `${coll}: changing another organisation's document`);
    assert.equal(accepts(w, 'uid-otherOrg', remove(coll)), false, `${coll}: deleting another organisation's document`);
    // ... and their own organisation is fine (the control).
    assert.equal(accepts(w, 'uid-otherOrg', create(coll, home(coll, { org_id: 'org2' }))), true, `${coll}: the same person in their own organisation`);
  }
  // A change may not re-tag the document with another organisation, not even by an organisation administrator.
  for (const coll of ['inspections', 'audits', 'checklist_templates', 'man_hours_entries'] as const) {
    const w = withDoc(newWorld(), coll);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, home(coll, { status: 'x' }))), true, `${coll}: control`);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, home(coll, { org_id: 'org2' }))), false, `${coll}: moving to another organisation`);
    assert.equal(accepts(w, uidOf('ADMIN'), change(coll, home(coll, { org_id: 'org2' }))), false, `${coll}: moving to another organisation, by the platform administrator`);
  }
  // The platform administrator can still change a document of another organisation (support work), as before.
  const other = withDoc(newWorld(), 'inspections', home('inspections', { org_id: 'org2' }));
  other.pointer('uid-admin2', { docId: 'u-admin2', org_id: 'org1', role: 'ADMIN', project_ids: [] });
  assert.equal(accepts(other, 'uid-admin2', change('inspections', home('inspections', { org_id: 'org2', status: 'x' }))), true, 'platform administrator, other organisation');
  // A change may not move a document to a project the writer is not on; an organisation administrator is not tied to projects.
  for (const coll of ['inspections', 'man_hours_entries'] as const) {
    const w = withDoc(newWorld(), coll);
    const moved = home(coll, { project_id: 'proj2' });
    assert.equal(accepts(w, uidOf('SUPERVISOR'), change(coll, moved)), false, `${coll}: a supervisor moving a document to another project`);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, moved)), true, `${coll}: an organisation administrator moving a document to another project`);
  }
  // A supervisor of another project can neither add to this project nor change its inspections or runs.
  for (const coll of PROJECT_SCOPED) {
    const w2 = withDoc(newWorld(), coll);
    assert.equal(accepts(w2, 'uid-otherProj', create(coll)), false, `${coll}: creating in a project the person is not on`);
    assert.equal(accepts(w2, 'uid-otherProj', change(coll, home(coll, { status: 'x' }))), false, `${coll}: changing in a project the person is not on`);
  }
  // Known limit: audits and templates carry no project_id, so a reviewer of another project can still change them.
  for (const coll of ['audits', 'checklist_templates'] as const) {
    const w3 = withDoc(newWorld(), coll);
    assert.equal(accepts(w3, 'uid-otherProj', change(coll, home(coll, { name: 'y' }))), true, `${coll}: no project scope (known limit)`);
  }
});

// ─── the writes the screens really make ────────────────────────────────────

test('the writes the screens make today still go through, for the people who make them', () => {
  const w = newWorld();
  // An inspection: a supervisor creates it, an inspector saves a draft and completes it, an HSE manager approves and archives it.
  const insp = { id: 'insp-1', org_id: 'org1', project_id: 'proj', status: 'Ongoing', audit_trail: [{ action: 'create' }], findings: [] };
  must(w, uidOf('SUPERVISOR'), { kind: 'set', path: '/inspections/insp-1', data: insp }, 'create an inspection');
  must(w, uidOf('INSPECTOR'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, findings: [{ id: 'f1' }] } }, 'save a draft');
  must(w, uidOf('INSPECTOR'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Completed', findings: [{ id: 'f1' }] } }, 'complete it');
  must(w, uidOf('HSE_MANAGER'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Approved' } }, 'approve it');
  must(w, uidOf('HSE_MANAGER'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Closed' } }, 'archive it');
  // A checklist run: a worker's housekeeping round, an HSE officer's checklist; neither can be rewritten afterwards.
  const run = { id: 'run-1', org_id: 'org1', project_id: 'proj', template_id: 'cl_1', status: 'completed', score: 80, results: {} };
  must(w, uidOf('WORKER'), { kind: 'set', path: '/checklist_runs/run-1', data: run }, 'a worker runs a checklist');
  must(w, uidOf('HSE_OFFICER'), { kind: 'set', path: '/checklist_runs/run-2', data: { ...run, id: 'run-2' } }, 'an HSE officer runs a checklist');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'update', path: '/checklist_runs/run-1', data: { ...run, score: 100 } }), false, 'the worker cannot raise their own score afterwards');
  // An audit: an HSE officer creates it and saves it again; an inspector adds a checklist template.
  const audit = { id: 'aud-1', org_id: 'org1', audit_number: 'AUD-2026-1000', status: 'In Progress', items: [] };
  must(w, uidOf('HSE_OFFICER'), { kind: 'set', path: '/audits/aud-1', data: audit }, 'create an audit');
  must(w, uidOf('HSE_OFFICER'), { kind: 'update', path: '/audits/aud-1', data: { ...audit, status: 'Completed' } }, 'complete an audit');
  must(w, uidOf('INSPECTOR'), { kind: 'set', path: '/checklist_templates/cl_new', data: { id: 'cl_new', org_id: 'org1', title: 'x', items: [] } }, 'create a template');
  // Man-hours: a supervisor logs a day and then logs the same day again (the same document, overwritten); a worker cannot.
  const hours = { id: 'proj_2026-12-05', org_id: 'org1', project_id: 'proj', log_date: '2026-12-05', hours: 640 };
  must(w, uidOf('SUPERVISOR'), { kind: 'set', path: '/man_hours_entries/proj_2026-12-05', data: hours }, 'log the hours of a day');
  must(w, uidOf('SUPERVISOR'), { kind: 'update', path: '/man_hours_entries/proj_2026-12-05', data: { ...hours, hours: 655 } }, 'log the same day again');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'set', path: '/man_hours_entries/proj_2026-12-06', data: { ...hours, id: 'proj_2026-12-06', log_date: '2026-12-06' } }), false, 'a worker logging hours');
  // The activity log: every member of the organisation adds entries as they work.
  for (const role of ['WORKER', 'SUPERVISOR', 'CLIENT_VIEWER', 'ORG_ADMIN']) {
    must(w, uidOf(role), { kind: 'set', path: `/audit_logs/log-${role}`, data: { org_id: 'org1', user_id: `u-${role}`, action: 'view' } }, `${role} writes a log entry`);
  }
});

// ─── forged writes ─────────────────────────────────────────────────────────

test('forged writes: signed out, no pointer, and a log entry rewritten by the person who wrote it', () => {
  for (const coll of COLLS) {
    const w = withDoc(newWorld(), coll);
    for (const who of [null, 'uid-nobody']) {
      assert.equal(accepts(w, who, create(coll)), false, `${coll}: create by ${who ?? 'a signed-out request'}`);
      assert.equal(accepts(w, who, change(coll, home(coll, { status: 'x' }))), false, `${coll}: change by ${who ?? 'a signed-out request'}`);
      assert.equal(accepts(w, who, remove(coll)), false, `${coll}: delete by ${who ?? 'a signed-out request'}`);
    }
  }
  const w = newWorld();
  const entry = { org_id: 'org1', user_id: 'u-WORKER', action: 'view' };
  must(w, uidOf('WORKER'), { kind: 'set', path: '/audit_logs/mine', data: entry }, 'the worker writes an entry');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'update', path: '/audit_logs/mine', data: { ...entry, action: 'nothing' } }), false, 'the author edits their own entry');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'delete', path: '/audit_logs/mine' }), false, 'the author deletes their own entry');
  assert.equal(accepts(w, uidOf('ADMIN'), { kind: 'delete', path: '/audit_logs/mine' }), false, 'the platform administrator deletes it');
});
