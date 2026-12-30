// The role lock on the old collections, run through the in-repo Firestore rules interpreter against the REAL text of
// firestore.rules (not a copy). Two batches, both hand-written rules (not generated):
//   first batch   inspections, audits, checklist templates and runs, man-hours, the activity log
//   second batch  the 31 other old collections: registers, plans and RAMS, training, contractors, PPE, environment,
//                 legal, waste, emergency, documents, observations and the four privacy registers
// Reading is proved unchanged, except nine registers narrowed on purpose (src/lib/readAudience.ts); writing is proved to need a role (every role x collection x create / change / delete
// against the role lists); the writes the screens really make still go through; forged writes are refused; and a guard
// fails if any hand-written collection is left open to every member (the identity records have their own suite).
// Phase 2 replaces the inspections, audits and checklist blocks with generated rules; Phase 3 does the same for plans and RAMS.
import test from 'node:test';
import { GO_LIVE } from '../src/lib/inspections/model';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { World, type Op } from './helpers/rulesSim';
import { rules } from './helpers/ptwFixtures';
import { STAFF, REVIEWERS, APPROVERS } from '../src/lib/shared/roles';
import { AUDIENCES, NARROWED_READS } from '../src/lib/readAudience';

const REAL = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');

// Once GO_LIVE is true `inspections` has generated rules (tests/inspections.rules.sim.test.ts) and leaves this hand-written list.
const OUT = (c: string) => GO_LIVE && c === 'inspections';
const FIRST_BATCH = (['inspections', 'audits', 'checklist_templates', 'checklist_runs', 'man_hours_entries', 'audit_logs'] as const).filter(c => !OUT(c));
/** Registers kept by reviewers for the whole organisation (the document carries no project_id). */
const ORG_REGISTERS = [
  'projects', 'signs', 'training_courses', 'training_records', 'chemicals', 'contractor_companies', 'ppe_items',
  'ffd_assessments', 'legal_compliance_items', 'emergency_plans', 'emergency_drills', 'controlled_documents',
  'compliance_tracking', 'rca_records',
] as const;
/** Registers kept by reviewers per project (the document carries a project_id). */
const PROJECT_REGISTERS = [
  'plans', 'rams', 'tbt_sessions', 'training_sessions', 'hazards', 'contractor_workers', 'ppe_assignments',
  'shift_logs', 'env_readings', 'waste_records', 'safety_meetings', 'site_access_logs',
] as const;
const PRIVACY = ['dsar_requests', 'retention_policies', 'processing_activities', 'data_breaches'] as const;
const COLLS = [...FIRST_BATCH, ...ORG_REGISTERS, ...PROJECT_REGISTERS, 'bbs_observations', ...PRIVACY] as const;
type Coll = (typeof COLLS)[number];
/** The ones whose documents carry a project_id (audits, templates, log entries and the org-wide registers do not). */
const PROJECT_SCOPED: readonly Coll[] = [...(GO_LIVE ? [] : ['inspections' as Coll]), 'checklist_runs', 'man_hours_entries', ...PROJECT_REGISTERS, 'bbs_observations'];
/** Every record collection: all of them but the activity log. */
const RECORDS: readonly Coll[] = COLLS.filter(c => c !== 'audit_logs');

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
/** The `allow` statements of one block body, comments removed. */
function statementsOf(coll: string, body: string): Allow[] {
  const allows: Allow[] = [];
  for (const stmt of body.replace(/\/\/[^\n]*/g, '').split(';')) {
    if (!stmt.trim()) continue;
    const m = /^\s*allow\s+([a-z, ]+?)\s*:\s*if\s+([\s\S]+?)\s*$/.exec(stmt);
    assert.ok(m, `${coll}: cannot read the statement "${stmt.trim()}"`);
    const ops: string[] = [];
    for (const o of (m as RegExpExecArray)[1].split(',').map(s => s.trim())) {
      if (o === 'write') ops.push('create', 'update', 'delete'); else ops.push(o);
    }
    allows.push({ ops, expr: (m as RegExpExecArray)[2].replace(/\s+/g, ' ') });
  }
  return allows;
}
function parseMatch(coll: string): { path: string; allows: Allow[] } {
  const found = blocksOf(REAL, coll);
  assert.equal(found.length, 1, `${coll}: expected one match block in firestore.rules, found ${found.length}`);
  return { path: `/${coll}/{docId}`, allows: statementsOf(coll, found[0].body) };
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

test('firestore.rules: one hand-written block for each collection (37; 36 once inspections has generated rules), and the helpers are the ones these tests copy', () => {
  assert.equal(COLLS.length, GO_LIVE ? 36 : 37);
  assert.equal(new Set(COLLS).size, COLLS.length, 'a collection is listed twice');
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

/** What every one of these collections said about reading before the lock: the project where the document has one, else the organisation. */
const OLD_READ = Object.fromEntries(COLLS.map(c => [c, PROJECT_SCOPED.includes(c) ? 'isAccessible(resource.data)' : 'isOrgScoped(resource.data)'])) as Record<Coll, string>;

/** The read rule of a narrowed register: the organisation, and then the role (reviewers or approvers). */
const NARROWED_EXPR = { reviewers: 'isOrgScoped(resource.data) && isReviewer(myPointer())', approvers: 'isOrgScoped(resource.data) && isApprover(myPointer())' } as const;

/** Narrowed since to a part of the collection; who reads which part is proven in tests/rules.isolation.test.ts. */
const PARTLY_READ: Partial<Record<Coll, Record<string, string>>> = {
  projects: { get: 'isOrgScoped(resource.data) && (!isProjectRestricted() || docId in myProjectIds())', list: 'isOrgScoped(resource.data) && !isProjectRestricted()' },
  training_records: { read: 'isOrgScoped(resource.data) && (isStaff(myPointer()) || resource.data.user_id == myPointer().docId)' },
};

test('reading is exactly as it was (except what was narrowed on purpose): the people of the organisation, and of the project where the document has one', () => {
  const w = newWorld();
  for (const coll of COLLS) {
    const partly = PARTLY_READ[coll];
    if (partly) {
      for (const [op, expr] of Object.entries(partly)) assert.equal(exprOf(coll, op), expr, `${coll}: the ${op} rule changed`);
      withDoc(w, coll);
      for (const who of ['uid-otherOrg', null, 'uid-nobody']) assert.equal(w.canRead(who, pathOf(coll), 0), false, `${coll}: ${who ?? 'signed out'}`);
      continue;
    }
    const audience = NARROWED_READS[coll];
    assert.equal(exprOf(coll, 'read'), audience ? NARROWED_EXPR[audience] : OLD_READ[coll], `${coll}: the read rule changed`);
    withDoc(w, coll);
    for (const role of ROLES) assert.equal(w.canRead(uidOf(role), pathOf(coll), 0), audience ? AUDIENCES[audience].includes(role) : true, `${coll}: ${role} of the organisation and project`);
    assert.equal(w.canRead('uid-otherOrg', pathOf(coll), 0), false, `${coll}: another organisation`);
    // Audits, templates, log entries and the org-wide registers carry no project_id, so a supervisor of another project still reads them (a known limit).
    assert.equal(w.canRead('uid-otherProj', pathOf(coll), 0), audience ? AUDIENCES[audience].includes('SUPERVISOR') : !PROJECT_SCOPED.includes(coll), `${coll}: a supervisor of another project`);
    assert.equal(w.canRead(null, pathOf(coll), 0), false, `${coll}: signed out`);
    assert.equal(w.canRead('uid-nobody', pathOf(coll), 0), false, `${coll}: signed in but no pointer yet`);
  }
});

// ─── writing needs a role ──────────────────────────────────────────────────

type Who = { create: readonly string[]; change: readonly string[]; remove: readonly string[] };
const ALLOWED = {} as Record<Coll, Who>;
if (!GO_LIVE) ALLOWED.inspections = { create: REVIEWERS, change: REVIEWERS, remove: APPROVERS };
ALLOWED.audits = { create: REVIEWERS, change: REVIEWERS, remove: APPROVERS };
ALLOWED.checklist_templates = { create: REVIEWERS, change: REVIEWERS, remove: APPROVERS };
ALLOWED.checklist_runs = { create: STAFF, change: [], remove: APPROVERS };
ALLOWED.man_hours_entries = { create: REVIEWERS, change: REVIEWERS, remove: APPROVERS };
ALLOWED.audit_logs = { create: ROLES, change: [], remove: [] }; // any member of the organisation writes a log entry
for (const c of [...ORG_REGISTERS, ...PROJECT_REGISTERS]) ALLOWED[c] = { create: REVIEWERS, change: REVIEWERS, remove: APPROVERS };
ALLOWED.bbs_observations = { create: STAFF, change: REVIEWERS, remove: APPROVERS };
for (const c of PRIVACY) ALLOWED[c] = { create: APPROVERS, change: APPROVERS, remove: APPROVERS };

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

test('in plain words (first batch), independent of the role lists', () => {
  const w = newWorld();
  for (const coll of COLLS) withDoc(w, coll);
  const records = (['inspections', 'audits', 'checklist_templates', 'checklist_runs'] as const).filter(c => !OUT(c));

  // A read-only client viewer, and a role the organisation made up, write no record at all.
  for (const who of ['CLIENT_VIEWER', 'SAFETY_COORDINATOR']) for (const coll of records) {
    assert.equal(accepts(w, uidOf(who), create(coll)), false, `${who} creating in ${coll}`);
    assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), false, `${who} changing in ${coll}`);
    assert.equal(accepts(w, uidOf(who), remove(coll)), false, `${who} deleting in ${coll}`);
  }
  // A worker runs a checklist but does not conduct an inspection, write an audit or edit a template.
  assert.equal(accepts(w, uidOf('WORKER'), create('checklist_runs')), true, 'a worker runs a checklist');
  for (const coll of (['inspections', 'audits', 'checklist_templates'] as const).filter(c => !OUT(c))) assert.equal(accepts(w, uidOf('WORKER'), create(coll)), false, `a worker creating in ${coll}`);
  // A supervisor and an inspector conduct and change inspections; neither deletes one.
  for (const who of GO_LIVE ? [] : ['SUPERVISOR', 'INSPECTOR']) {
    assert.equal(accepts(w, uidOf(who), create('inspections')), true, `${who} creates an inspection`);
    assert.equal(accepts(w, uidOf(who), change('inspections', home('inspections', { status: 'Completed' }))), true, `${who} saves an inspection`);
    assert.equal(accepts(w, uidOf(who), remove('inspections')), false, `${who} deletes an inspection`);
  }
  // An HSE manager and the administrators delete one.
  for (const who of GO_LIVE ? [] : ['HSE_MANAGER', 'ORG_ADMIN', 'ADMIN']) assert.equal(accepts(w, uidOf(who), remove('inspections')), true, `${who} deletes an inspection`);
  // A finished checklist run is a record: nobody rewrites it.
  for (const role of ROLES) assert.equal(accepts(w, uidOf(role), change('checklist_runs', home('checklist_runs', { status: 'edited' }))), false, `${role} rewriting a run`);
  // Nobody, the platform administrator included, changes or deletes a log entry; everybody of the organisation may add one.
  for (const role of ROLES) {
    assert.equal(accepts(w, uidOf(role), change('audit_logs', home('audit_logs', { name: 'edited' }))), false, `${role} editing a log entry`);
    assert.equal(accepts(w, uidOf(role), remove('audit_logs')), false, `${role} deleting a log entry`);
    assert.equal(accepts(w, uidOf(role), create('audit_logs')), true, `${role} adding a log entry`);
  }
});

test('in plain words (second batch): the registers, the observations and the privacy records', () => {
  const w = newWorld();
  for (const coll of COLLS) withDoc(w, coll);
  const registers: readonly Coll[] = [...ORG_REGISTERS, ...PROJECT_REGISTERS, 'man_hours_entries'];

  // A read-only client viewer, and a role the organisation made up, write nothing anywhere (the activity log excepted).
  for (const who of ['CLIENT_VIEWER', 'SAFETY_COORDINATOR']) for (const coll of RECORDS) {
    assert.equal(accepts(w, uidOf(who), create(coll)), false, `${who} creating in ${coll}`);
    assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), false, `${who} changing in ${coll}`);
    assert.equal(accepts(w, uidOf(who), remove(coll)), false, `${who} deleting in ${coll}`);
  }
  // A worker may add exactly three things: a checklist run, an observation and a log entry. Nothing else, and changes or deletes nothing.
  const workerCreates = COLLS.filter(c => accepts(w, uidOf('WORKER'), create(c)));
  assert.deepEqual([...workerCreates].sort(), ['audit_logs', 'bbs_observations', 'checklist_runs']);
  for (const coll of COLLS) {
    assert.equal(accepts(w, uidOf('WORKER'), change(coll, home(coll, { status: 'x' }))), false, `a worker changing in ${coll}`);
    assert.equal(accepts(w, uidOf('WORKER'), remove(coll)), false, `a worker deleting in ${coll}`);
  }
  // Supervisors, HSE officers, inspectors and site leads keep the registers (add and change) but delete nothing, and keep no privacy record.
  for (const who of ['SUPERVISOR', 'HSE_OFFICER', 'INSPECTOR', 'CUSTOM_SITE_LEAD']) {
    for (const coll of registers) {
      assert.equal(accepts(w, uidOf(who), create(coll)), true, `${who} adding to ${coll}`);
      assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), true, `${who} changing in ${coll}`);
      assert.equal(accepts(w, uidOf(who), remove(coll)), false, `${who} deleting from ${coll}`);
    }
    assert.equal(accepts(w, uidOf(who), create('bbs_observations')), true, `${who} reporting an observation`);
    assert.equal(accepts(w, uidOf(who), change('bbs_observations', home('bbs_observations', { status: 'x' }))), true, `${who} reviewing an observation`);
    for (const coll of PRIVACY) {
      assert.equal(accepts(w, uidOf(who), create(coll)), false, `${who} adding to ${coll}`);
      assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), false, `${who} changing in ${coll}`);
      assert.equal(accepts(w, uidOf(who), remove(coll)), false, `${who} deleting from ${coll}`);
    }
  }
  // An HSE manager and the administrators keep, change and delete all of it, the privacy records included.
  for (const who of ['HSE_MANAGER', 'ORG_ADMIN', 'ADMIN']) for (const coll of [...registers, 'bbs_observations', ...PRIVACY] as Coll[]) {
    assert.equal(accepts(w, uidOf(who), create(coll)), true, `${who} adding to ${coll}`);
    assert.equal(accepts(w, uidOf(who), change(coll, home(coll, { status: 'x' }))), true, `${who} changing in ${coll}`);
    assert.equal(accepts(w, uidOf(who), remove(coll)), true, `${who} deleting from ${coll}`);
  }
});

test('man-hours, the hours behind the injury rates: reviewers log and correct a day, approvers delete it, workers and viewers cannot touch it', () => {
  const w = newWorld();
  const path = '/man_hours_entries/proj_2026-12-09';
  const day = { id: 'proj_2026-12-09', org_id: 'org1', project_id: 'proj', log_date: '2026-12-09', hours: 480 };
  must(w, uidOf('SUPERVISOR'), { kind: 'set', path, data: day }, 'a supervisor logs the day');
  must(w, uidOf('HSE_OFFICER'), { kind: 'update', path, data: { ...day, hours: 500 } }, 'an HSE officer corrects the day');
  for (const who of ['WORKER', 'CLIENT_VIEWER', 'SAFETY_COORDINATOR']) {
    assert.equal(accepts(w, uidOf(who), { kind: 'update', path, data: { ...day, hours: 9999999 } }), false, `${who} changing the hours`);
    assert.equal(accepts(w, uidOf(who), { kind: 'set', path: '/man_hours_entries/proj_2026-12-10', data: { ...day, id: 'proj_2026-12-10', log_date: '2026-12-10' } }), false, `${who} logging a day`);
    assert.equal(accepts(w, uidOf(who), { kind: 'delete', path }), false, `${who} deleting a day`);
  }
  assert.equal(accepts(w, uidOf('SUPERVISOR'), { kind: 'delete', path }), false, 'a supervisor deleting a day');
  assert.equal(accepts(w, uidOf('HSE_MANAGER'), { kind: 'delete', path }), true, 'an HSE manager deleting a day');
  // A day cannot be logged into a project the writer is not on, nor moved to one.
  assert.equal(accepts(w, 'uid-otherProj', { kind: 'set', path: '/man_hours_entries/proj_2026-12-11', data: { ...day, id: 'proj_2026-12-11', log_date: '2026-12-11' } }), false, 'a supervisor of another project logging a day here');
  assert.equal(accepts(w, uidOf('SUPERVISOR'), { kind: 'update', path, data: { ...day, project_id: 'proj2' } }), false, 'a supervisor moving a day to another project');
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
  const changeable = COLLS.filter(c => ALLOWED[c].change.length > 0);
  assert.equal(changeable.length, COLLS.length - 2, 'every collection but the runs and the log can be changed');
  for (const coll of changeable) {
    const w = withDoc(newWorld(), coll);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, home(coll, { status: 'x' }))), true, `${coll}: control`);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, home(coll, { org_id: 'org2' }))), false, `${coll}: moving to another organisation`);
    assert.equal(accepts(w, uidOf('ADMIN'), change(coll, home(coll, { org_id: 'org2' }))), false, `${coll}: moving to another organisation, by the platform administrator`);
  }
  // The platform administrator can still change a document of another organisation (support work), as before.
  for (const coll of (['inspections', 'chemicals', 'plans'] as const).filter(c => !OUT(c))) {
    const other = withDoc(newWorld(), coll, home(coll, { org_id: 'org2' }));
    other.pointer('uid-admin2', { docId: 'u-admin2', org_id: 'org1', role: 'ADMIN', project_ids: [] });
    assert.equal(accepts(other, 'uid-admin2', change(coll, home(coll, { org_id: 'org2', status: 'x' }))), true, `${coll}: platform administrator, other organisation`);
  }
  // A change may not move a document to a project the writer is not on; an organisation administrator is not tied to projects.
  const moveable = PROJECT_SCOPED.filter(c => ALLOWED[c].change.includes('SUPERVISOR'));
  assert.equal(moveable.length, PROJECT_SCOPED.length - 1, 'every project-scoped collection but the runs');
  for (const coll of moveable) {
    const w = withDoc(newWorld(), coll);
    const moved = home(coll, { project_id: 'proj2' });
    assert.equal(accepts(w, uidOf('SUPERVISOR'), change(coll, moved)), false, `${coll}: supervisor moving a document to another project`);
    assert.equal(accepts(w, uidOf('ORG_ADMIN'), change(coll, moved)), true, `${coll}: organisation administrator moving a document to another project`);
  }
  // ... nor take a document over by moving it into their own project.
  for (const coll of moveable) {
    const w4 = withDoc(newWorld(), coll);
    assert.equal(accepts(w4, 'uid-otherProj', change(coll, home(coll, { project_id: 'proj2' }))), false, `${coll}: taking over a document of another project`);
  }
  // A supervisor of another project can neither add to this project nor change its documents.
  for (const coll of PROJECT_SCOPED) {
    const w2 = withDoc(newWorld(), coll);
    assert.equal(accepts(w2, 'uid-otherProj', create(coll)), false, `${coll}: creating in a project the person is not on`);
    assert.equal(accepts(w2, 'uid-otherProj', change(coll, home(coll, { status: 'x' }))), false, `${coll}: changing in a project the person is not on`);
  }
  // Known limit: audits, templates and the org-wide registers carry no project_id, so a reviewer of another project can still change them.
  for (const coll of COLLS.filter(c => !PROJECT_SCOPED.includes(c) && ALLOWED[c].change.includes('SUPERVISOR'))) {
    const w3 = withDoc(newWorld(), coll);
    assert.equal(accepts(w3, 'uid-otherProj', change(coll, home(coll, { name: 'y' }))), true, `${coll}: no project scope (known limit)`);
  }
});

// ─── the writes the screens really make ────────────────────────────────────

test('the writes the screens make today still go through (first batch), for the people who make them', () => {
  const w = newWorld();
  // An inspection: a supervisor creates it, an inspector saves a draft and completes it, an HSE manager approves and archives it.
  const insp = { id: 'insp-1', org_id: 'org1', project_id: 'proj', status: 'Ongoing', audit_trail: [{ action: 'create' }], findings: [] };
  if (!GO_LIVE) {
  must(w, uidOf('SUPERVISOR'), { kind: 'set', path: '/inspections/insp-1', data: insp }, 'create an inspection');
  must(w, uidOf('INSPECTOR'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, findings: [{ id: 'f1' }] } }, 'save a draft');
  must(w, uidOf('INSPECTOR'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Completed', findings: [{ id: 'f1' }] } }, 'complete it');
  must(w, uidOf('HSE_MANAGER'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Approved' } }, 'approve it');
  must(w, uidOf('HSE_MANAGER'), { kind: 'update', path: '/inspections/insp-1', data: { ...insp, status: 'Closed' } }, 'archive it');
  }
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
  // The activity log: every member of the organisation adds entries as they work.
  for (const role of ['WORKER', 'SUPERVISOR', 'CLIENT_VIEWER', 'ORG_ADMIN']) {
    must(w, uidOf(role), { kind: 'set', path: `/audit_logs/log-${role}`, data: { org_id: 'org1', user_id: `u-${role}`, action: 'view' } }, `${role} writes a log entry`);
  }
});

test('the writes the screens make today still go through (second batch): plans, training, observations, registers, privacy', () => {
  const w = newWorld();
  const ok = (who: string, op: Op, what: string) => must(w, uidOf(who), op, what);
  // Plans and RAMS: a supervisor drafts, saves and submits; a manager approves; only an approver deletes.
  for (const [coll, id] of [['plans', 'plan-1'], ['rams', 'rams-1']] as const) {
    const doc = { id, org_id: 'org1', project_id: 'proj', status: 'draft', audit_trail: [] };
    ok('SUPERVISOR', { kind: 'set', path: `/${coll}/${id}`, data: doc }, `a supervisor drafts ${coll}`);
    ok('SUPERVISOR', { kind: 'update', path: `/${coll}/${id}`, data: { ...doc, status: 'submitted' } }, `a supervisor submits ${coll}`);
    ok('HSE_MANAGER', { kind: 'update', path: `/${coll}/${id}`, data: { ...doc, status: 'approved' } }, `a manager approves ${coll}`);
    assert.equal(accepts(w, uidOf('SUPERVISOR'), { kind: 'delete', path: `/${coll}/${id}` }), false, `a supervisor deleting ${coll}`);
    ok('HSE_MANAGER', { kind: 'delete', path: `/${coll}/${id}` }, `a manager deletes ${coll}`);
  }
  // A project: a supervisor registers one and edits it; a worker cannot.
  ok('SUPERVISOR', { kind: 'set', path: '/projects/p-1', data: { id: 'p-1', org_id: 'org1', name: 'Tower', status: 'active' } }, 'a supervisor registers a project');
  ok('SUPERVISOR', { kind: 'update', path: '/projects/p-1', data: { id: 'p-1', org_id: 'org1', name: 'Tower B', status: 'active' } }, 'a supervisor edits it');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'update', path: '/projects/p-1', data: { id: 'p-1', org_id: 'org1', name: 'x', status: 'archived' } }), false, 'a worker editing a project');
  // Training: a supervisor makes a course, schedules a session, saves the attendance and closes it; closing writes one record per
  // person trained (for somebody else); the worker who was trained cannot rewrite their own record.
  ok('SUPERVISOR', { kind: 'set', path: '/training_courses/course_1', data: { id: 'course_1', org_id: 'org1', title: 'Work at height' } }, 'a supervisor makes a course');
  const session = { id: 'ts_1', org_id: 'org1', project_id: 'proj', course_id: 'course_1', status: 'scheduled', roster: [], attendance: [] };
  ok('SUPERVISOR', { kind: 'set', path: '/training_sessions/ts_1', data: session }, 'a supervisor schedules a session');
  ok('SUPERVISOR', { kind: 'update', path: '/training_sessions/ts_1', data: { ...session, roster: ['u-WORKER'], attendance: [{ user_id: 'u-WORKER' }] } }, 'a supervisor saves the attendance');
  const rec = { id: 'rec-1', org_id: 'org1', user_id: 'u-WORKER', course_id: 'course_1', certificate_no: 'C-1' };
  ok('SUPERVISOR', { kind: 'set', path: '/training_records/rec-1', data: rec }, 'closing the session issues a record');
  ok('SUPERVISOR', { kind: 'update', path: '/training_records/rec-1', data: { ...rec, revoked_at: '2026-12-10' } }, 'a certificate is revoked');
  ok('SUPERVISOR', { kind: 'update', path: '/training_sessions/ts_1', data: { ...session, status: 'completed' } }, 'a supervisor closes the session');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'update', path: '/training_records/rec-1', data: { ...rec, certificate_no: 'C-2' } }), false, 'the trained worker rewriting their own record');
  // Observations: a worker reports one; only a reviewer changes it.
  const obs = { id: 'obs-1', org_id: 'org1', project_id: 'proj', type: 'Positive', status: 'Open' };
  ok('WORKER', { kind: 'set', path: '/bbs_observations/obs-1', data: obs }, 'a worker reports an observation');
  assert.equal(accepts(w, uidOf('WORKER'), { kind: 'update', path: '/bbs_observations/obs-1', data: { ...obs, status: 'Closed' } }), false, 'the worker closing their own observation');
  ok('SUPERVISOR', { kind: 'update', path: '/bbs_observations/obs-1', data: { ...obs, status: 'Closed' } }, 'a supervisor closes it');
  // Registers: an HSE officer logs readings, waste, legal items, chemicals; a supervisor logs the site access of the day and logs it again.
  ok('HSE_OFFICER', { kind: 'set', path: '/env_readings/e-1', data: { id: 'e-1', org_id: 'org1', project_id: 'proj', parameter: 'Dust' } }, 'an environmental reading');
  ok('HSE_OFFICER', { kind: 'set', path: '/waste_records/w-1', data: { id: 'w-1', org_id: 'org1', project_id: 'proj', type: 'Metal' } }, 'a waste record');
  ok('HSE_OFFICER', { kind: 'set', path: '/legal_compliance_items/l-1', data: { id: 'l-1', org_id: 'org1', title: 'Permit' } }, 'a legal item');
  ok('HSE_OFFICER', { kind: 'set', path: '/chemicals/c-1', data: { id: 'c-1', org_id: 'org1', name: 'Thinner' } }, 'a chemical');
  const access = { id: 'a-1', org_id: 'org1', project_id: 'proj', log_date: '2026-12-09', headcount: 40 };
  ok('SUPERVISOR', { kind: 'set', path: '/site_access_logs/a-1', data: access }, 'a supervisor logs the site access');
  ok('SUPERVISOR', { kind: 'update', path: '/site_access_logs/a-1', data: { ...access, headcount: 42 } }, 'a supervisor logs the same day again');
  ok('SUPERVISOR', { kind: 'set', path: '/shift_logs/s-1', data: { id: 's-1', org_id: 'org1', project_id: 'proj', hours: 10 } }, 'a shift log');
  // Privacy: an organisation administrator records a request and completes it; an HSE manager records a breach and reports it; a supervisor cannot.
  const dsr = { id: 'dsr-1', org_id: 'org1', status: 'Pending' };
  ok('ORG_ADMIN', { kind: 'set', path: '/dsar_requests/dsr-1', data: dsr }, 'a data request is recorded');
  ok('ORG_ADMIN', { kind: 'update', path: '/dsar_requests/dsr-1', data: { ...dsr, status: 'Completed' } }, 'a data request is completed');
  const breach = { id: 'br-1', org_id: 'org1', status: 'Open' };
  ok('HSE_MANAGER', { kind: 'set', path: '/data_breaches/br-1', data: breach }, 'a breach is recorded');
  ok('HSE_MANAGER', { kind: 'update', path: '/data_breaches/br-1', data: { ...breach, status: 'Reported' } }, 'a breach is reported');
  assert.equal(accepts(w, uidOf('SUPERVISOR'), { kind: 'set', path: '/data_breaches/br-2', data: { id: 'br-2', org_id: 'org1', status: 'Open' } }), false, 'a supervisor recording a breach');
  assert.equal(accepts(w, uidOf('SUPERVISOR'), { kind: 'update', path: '/dsar_requests/dsr-1', data: { ...dsr, status: 'Rejected' } }), false, 'a supervisor rejecting a data request');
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

// ─── nothing is left open ──────────────────────────────────────────────────

test('no hand-written collection is left open to every member (the identity records have their own suite; the activity log is open to add, by design)', () => {
  const ranges = generatedRanges(REAL);
  // The identity records (the pointer, the users, the organisations) are not role lists: a person edits their own profile and
  // claims their own invite. They have rules of their own and their own suite, tests/identity.rules.sim.test.ts.
  const OWN_SUITE = ['users_by_uid', 'users', 'organizations'];
  const BY_DESIGN = ['audit_logs'];
  const roleChecked = (expr: string) => /\bis(Staff|Reviewer|Approver|Overrider)\(/.test(expr) || /\bcan[A-Z]\w*\(/.test(expr) || expr.trim() === 'false';
  const open: string[] = [];
  let scanned = 0;
  const re = /match \/([a-zA-Z_]+)\/\{[a-zA-Z]+\}\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(REAL))) {
    if (ranges.some(([a, b]) => m!.index > a && m!.index < b)) continue; // generated sections have their own tests
    scanned++;
    if (OWN_SUITE.includes(m[1])) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    const from = i;
    while (i < REAL.length && depth > 0) { const c = REAL[i++]; if (c === '{') depth++; else if (c === '}') depth--; }
    const writes = statementsOf(m[1], REAL.slice(from, i - 1)).filter(s => s.ops.some(o => o !== 'read' && o !== 'get' && o !== 'list'));
    if (writes.some(s => !roleChecked(s.expr))) open.push(m[1]);
  }
  assert.ok(scanned >= 40, `only ${scanned} hand-written blocks were found: the scan itself is broken`);
  assert.deepEqual(open.sort(), [...BY_DESIGN].sort(),
    'a collection can be written by every member: add a role check (or, on purpose, list it here)');
  for (const coll of COLLS.filter(c => c !== 'audit_logs')) assert.ok(!open.includes(coll), `${coll} is open again`);
});
