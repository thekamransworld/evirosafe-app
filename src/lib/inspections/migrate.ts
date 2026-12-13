// The one-off MOVE of records made before the numbered system (old inspections, old audits, old checklist runs) into
// the `inspections` collection as numbered records. Pure: no Firebase, no clock.
//
// An old record is COPIED, never changed: the copy gets a number (INS-/AUD-/CHK-YYYY-NNNN, oldest first), keeps the old
// id in legacy_id and its old status in legacy_status, and keeps the dates it had. The old record stays where it is,
// read-only once the new rules are live, until somebody has checked the copy. The copy's id is derived from the old id
// (mig_i_<id>), so running the move again can never copy the same record twice. scripts/upgrade-inspections.mjs does a
// dry run by default. What cannot be carried over faithfully is listed as a warning for each record.

import { SERVER_TIME, tsMarker } from '../shared/writes';
import { MAX, formatNumber, type Kind, type Stage } from './model';
import { scoreInspection, type ActorLike, type AnswerRec, type EvidenceRef, type Finding, type TemplateItem } from './engine';

export type LegacySource = 'inspections' | 'audits' | 'checklist_runs';
const SOURCE_CODE: Record<LegacySource, string> = { inspections: 'i', audits: 'a', checklist_runs: 'r' };
/** The id of the copy: the same old record always gives the same id, which is what makes a second run harmless. */
export const targetIdOf = (source: LegacySource, legacyId: string) => `mig_${SOURCE_CODE[source]}_${legacyId}`;

/** The twelve statuses the old inspections could have, and where each goes. 'Completed' counted as done in the old screens: it becomes closed (a reviewer can reopen it). */
export const INSPECTION_STAGE: Record<string, Stage> = {
  Draft: 'scheduled', Scheduled: 'scheduled', Overdue: 'scheduled',
  Ongoing: 'in_progress', 'In Progress': 'in_progress',
  Submitted: 'submitted', 'Under Review': 'submitted', 'Pending Review': 'submitted',
  Completed: 'closed', Approved: 'closed', Closed: 'closed', Archived: 'closed',
};
export const AUDIT_STAGE: Record<string, Stage> = { in_progress: 'in_progress', completed: 'closed', cancelled: 'cancelled' };
export const RUN_STAGE: Record<string, Stage> = { in_progress: 'in_progress', completed: 'closed' };

type Row = Record<string, any>;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
/** Characters that would break a dotted field path (answers.<id>), as in the engine. */
const BAD_ID = /[./\[\]~*`]/g;
const cleanId = (v: unknown) => str(v).replace(BAD_ID, '_');
const ms = (v: unknown): number => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : NaN; };
const isoDay = (v: unknown): string => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(str(v)); return m && Number.isFinite(Date.parse(m[1])) ? m[1] : ''; };
const RISKS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', critical: 'Critical' };

/** Keeps https links that are real photos; drops anything else, and the random stock photos the old create screen stored instead of the chosen files. */
function evidenceOf(urls: unknown): { kept: EvidenceRef[]; dropped: number } {
  const kept: EvidenceRef[] = [];
  let dropped = 0;
  for (const u of Array.isArray(urls) ? urls : []) {
    const s = str(u);
    if (/^https:\/\//i.test(s) && !/unsplash\.com/i.test(s) && s.length <= 2000 && kept.length < MAX.evidence) kept.push({ url: s });
    else if (s) dropped++;
  }
  return { kept, dropped };
}

export interface PersonRef { id: string; name?: string }
export interface MigrationInput {
  /** Old inspections: the documents of the inspections collection that have no number. */
  inspections: Row[];
  audits: Row[];
  runs: Row[];
  /** The ids of EVERY document now in the inspections collection (copies made by an earlier run are found by their id). */
  existingIds: string[];
  /** The organisation's checklist templates by id, for the text of the items. */
  templates?: Record<string, { title?: string; items?: Array<{ id: unknown; text?: unknown; category?: unknown }> }>;
  people?: PersonRef[];
  now: number;
}

export interface Candidate {
  source: LegacySource;
  legacyId: string;
  ref: string;
  targetId: string;
  kind: Kind;
  stage: Stage;
  legacyStatus: string;
  legacyNumber?: string;
  /** Oldest first: the new numbers follow the order the records were made. */
  sortKey: string;
  whenMs: number;
  createdMs: number;
  draft: Record<string, unknown>;
  warnings: string[];
}
export interface MigrationPlan {
  toCreate: Candidate[];
  alreadyCopied: number;
  skipped: Array<{ ref: string; reason: string }>;
  warnings: Array<{ ref: string; warning: string }>;
  counts: Record<Kind, number>;
  /** "old status -> new stage" with how many records take that road, for the dry run's table. */
  moves: Record<string, number>;
}

interface Ctx { templates: NonNullable<MigrationInput['templates']>; people: PersonRef[]; now: number }
type Built = Omit<Candidate, 'source' | 'legacyId' | 'ref' | 'targetId'>;

/** A person by id, or by exactly one matching name; '' when nobody can be told for sure. */
function personId(c: Ctx, v: unknown): string {
  const s = str(v);
  if (!s) return '';
  if (c.people.some(p => p.id === s)) return s;
  const byName = c.people.filter(p => str(p.name).toLowerCase() === s.toLowerCase());
  return byName.length === 1 ? byName[0].id : '';
}

const textOf = (t: unknown): string => {
  if (typeof t === 'string') return t.trim();
  if (t && typeof t === 'object') { const o = t as Record<string, unknown>; return str(o.en) || str(Object.values(o).find(x => typeof x === 'string' && str(x))); }
  return '';
};

/** The checklist: the template's items when it can be found, plus any item the old record names that the template lacks. */
function itemsOf(c: Ctx, templateId: string, used: string[], w: string[]): TemplateItem[] {
  const tpl = templateId ? c.templates[templateId] : undefined;
  const out: TemplateItem[] = [];
  const seen = new Set<string>();
  for (const it of tpl?.items ?? []) {
    const id = cleanId(it.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text: textOf(it.text) || `Checklist item ${id}`, ...(str(it.category) ? { section: str(it.category) } : {}) });
  }
  let missing = 0;
  for (const id of used) if (id && !seen.has(id)) { seen.add(id); out.push({ id, text: `Checklist item ${id}` }); missing++; }
  if (!tpl && out.length) w.push(`the text of the checklist items is not available (template "${templateId || 'none'}" was not found): the items are listed by number only`);
  else if (tpl && missing) w.push(`${missing} item(s) the record names are not in the template any more: listed by number only`);
  if (!out.length) w.push('no checklist items are recorded for it');
  return out;
}

const clean = <T,>(v: T): T => {
  if (Array.isArray(v)) return v.map(clean) as unknown as T;
  if (v && typeof v === 'object' && !(v as any).__sentinel) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x !== undefined) o[k] = clean(x);
    return o as T;
  }
  return v;
};

function findingFrom(c: Ctx, f: Row, i: number, conductor: string, w: string[], tally: { dropped: number; noOwner: number }): Finding & { legacy_status?: string } {
  const ev = evidenceOf(f.evidence_urls ?? (f.photo_url ? [f.photo_url] : []));
  tally.dropped += ev.dropped;
  const owner = personId(c, f.responsible_person_id) || conductor;
  if (!owner) tally.noOwner++;
  const risk = RISKS[str(f.risk_level ?? f.risk).toLowerCase()];
  if (!risk) w.push(`finding ${i + 1} has no risk level: recorded as Medium`);
  const item = cleanId(f.checklist_item_id ?? f.item_id);
  return {
    id: cleanId(f.id) || `f${i + 1}`,
    ...(item ? { item_id: item } : {}),
    description: str(f.description) || '(no description was recorded)',
    risk: risk || 'Medium',
    owner_id: owner,
    due_date: isoDay(f.due_date),
    ...(ev.kept.length ? { evidence: ev.kept } : {}),
    ...(str(f.status) ? { legacy_status: str(f.status) } : {}),
  };
}

function common(w: string[], tally: { dropped: number; noOwner: number }, findings: unknown[]) {
  if (tally.dropped) w.push(`${tally.dropped} photo link(s) were dropped: not a real https link, or a random stock photo the old create screen stored instead of the chosen file`);
  if (tally.noOwner) w.push(`${tally.noOwner} finding(s) have no person responsible`);
  if (findings.length) w.push(`${findings.length} finding(s) have no corrective action: the old system never made them into actions`);
}

function fromInspection(r: Row, c: Ctx): Built | { skip: string } {
  const legacyStatus = str(r.status);
  const stage = INSPECTION_STAGE[legacyStatus];
  if (!stage) return { skip: `status "${legacyStatus}" is not one the new system knows` };
  const w: string[] = [];
  const tally = { dropped: 0, noOwner: 0 };
  const conductor = personId(c, r.person_responsible_id);
  if (!conductor) w.push('no responsible person is recorded: the administrator who runs the move is listed as its conductor');
  const rawFindings: Row[] = Array.isArray(r.findings) ? r.findings : [];
  const passed = (Array.isArray(r.passed_item_ids) ? r.passed_item_ids : []).map(cleanId).filter(Boolean);
  const failedIds = rawFindings.map(f => cleanId(f.checklist_item_id)).filter(Boolean);
  const items = itemsOf(c, str(r.checklist_template_id), [...passed, ...failedIds], w);
  const answers: Record<string, AnswerRec> = {};
  for (const id of passed) answers[id] = { value: 'pass' };
  for (const id of failedIds) answers[id] = { value: 'fail' };
  const findings = rawFindings.map((f, i) => findingFrom(c, f, i, conductor, w, tally));
  common(w, tally, findings);
  if (!isoDay(r.schedule_at)) w.push('it has no valid scheduled date');
  if (!str(r.project_id)) w.push('it has no project: only administrators will see it');
  const created = ms(r.created_at);
  const when = ms(r.schedule_at);
  return {
    kind: 'inspection', stage, legacyStatus,
    sortKey: str(r.created_at) || str(r.schedule_at), whenMs: Number.isNaN(when) ? created : when, createdMs: created,
    warnings: w,
    draft: clean({
      kind: 'inspection', title: str(r.title) || 'Inspection (no title)', project_id: str(r.project_id) || undefined,
      location: str(r.location_area) ? { text: str(r.location_area) } : undefined,
      template: str(r.checklist_template_id) ? { id: str(r.checklist_template_id) } : undefined,
      items, due_date: isoDay(r.schedule_at) || undefined, conductor_id: conductor || undefined, answers, findings,
      legacy: { type: str(r.type), schedule_at: str(r.schedule_at), overall_comments: str(r.overall_comments), team_member_ids: r.team_member_ids, observers: r.observers, phase: str(r.phase) },
    }),
  };
}

const AUDIT_ANSWER: Record<string, string> = { yes: 'pass', no: 'fail', partial: 'partial', na: 'na' };

function fromAudit(r: Row, c: Ctx): Built | { skip: string } {
  const legacyStatus = str(r.status);
  const stage = AUDIT_STAGE[legacyStatus];
  if (!stage) return { skip: `status "${legacyStatus}" is not one the new system knows` };
  const w: string[] = [];
  const tally = { dropped: 0, noOwner: 0 };
  const conductor = personId(c, r.conducted_by);
  if (!conductor) w.push(`its auditor "${str(r.conducted_by) || '(none)'}" is not a person of the organisation: the administrator who runs the move is listed as its conductor`);
  const rows: Row[] = Array.isArray(r.items) ? r.items : [];
  const items: TemplateItem[] = [];
  const answers: Record<string, AnswerRec> = {};
  const findings: Array<Finding & { legacy_status?: string }> = [];
  rows.forEach((it, i) => {
    const id = cleanId(it.id) || `a${i + 1}`;
    items.push({ id, text: str(it.question) || `Audit item ${id}`, ...(str(it.category) ? { section: str(it.category) } : {}) });
    const value = AUDIT_ANSWER[str(it.response)];
    if (value) answers[id] = { value, ...(str(it.finding) && value !== 'pass' ? { note: str(it.finding) } : {}) };
    if (value === 'fail' || value === 'partial') {
      findings.push(findingFrom(c, { id: `f_${id}`, checklist_item_id: id, description: str(it.finding) || `Not compliant: ${str(it.question)}`, risk_level: '', photo_url: it.photo_url }, findings.length, conductor, w, tally));
    }
  });
  common(w, tally, findings);
  if (!items.length) w.push('no audit items are recorded for it');
  w.push('audits never had a project: it is visible to the whole organisation');
  const when = ms(r.conducted_at);
  return {
    kind: 'audit', stage, legacyStatus, legacyNumber: str(r.audit_number) || undefined,
    sortKey: str(r.conducted_at), whenMs: when, createdMs: when, warnings: w,
    draft: clean({
      kind: 'audit', title: str(r.title) || 'Audit (no title)', location: str(r.location) ? { text: str(r.location) } : undefined,
      items, conductor_id: conductor || undefined, answers, findings,
      scope: str(r.observations) || undefined,
      legacy: { type: str(r.type), overall_score: typeof r.overall_score === 'number' ? r.overall_score : null, recommendations: str(r.recommendations) },
    }),
  };
}

const RUN_ANSWER: Record<string, string> = { pass: 'pass', fail: 'fail', na: 'na' };

function fromRun(r: Row, c: Ctx): Built | { skip: string } {
  const legacyStatus = str(r.status);
  const stage = RUN_STAGE[legacyStatus];
  if (!stage) return { skip: `status "${legacyStatus}" is not one the new system knows` };
  const w: string[] = [];
  const tally = { dropped: 0, noOwner: 0 };
  const conductor = personId(c, r.executed_by_id);
  if (!conductor) w.push('the person who ran it is not a person of the organisation: the administrator who runs the move is listed as its conductor');
  const results: Row[] = Array.isArray(r.results) ? r.results : [];
  const itemIds = results.map(x => cleanId(x.item_id)).filter(Boolean);
  const tpl = c.templates[str(r.template_id)];
  const items = itemsOf(c, str(r.template_id), itemIds, w);
  const answers: Record<string, AnswerRec> = {};
  const findings: Array<Finding & { legacy_status?: string }> = [];
  for (const x of results) {
    const id = cleanId(x.item_id);
    const value = RUN_ANSWER[str(x.result)];
    if (!id || !value) continue;
    answers[id] = { value, ...(str(x.remarks) ? { note: str(x.remarks) } : {}) };
    if (value === 'fail') findings.push(findingFrom(c, { id: `f_${id}`, checklist_item_id: id, description: str(x.remarks) || '(failed; no remark was recorded)', evidence_urls: x.evidence_urls }, findings.length, conductor, w, tally));
  }
  common(w, tally, findings);
  const s = scoreInspection(items, answers);
  const notScored = s.percent === null;
  if (notScored && stage === 'closed') w.push(`not scored: ${s.unanswered ? `${s.unanswered} item(s) were never answered` : 'every item is "not applicable"'}${typeof r.score === 'number' ? ` (the old system stored ${r.score}%, which meant nothing)` : ''}`);
  const when = ms(r.executed_at);
  return {
    kind: 'quick', stage, legacyStatus, sortKey: str(r.executed_at), whenMs: when, createdMs: when, warnings: w,
    draft: clean({
      kind: 'quick', title: str(tpl?.title) || `Checklist run (${str(r.template_id) || 'no template'})`, project_id: str(r.project_id) || undefined,
      template: str(r.template_id) ? { id: str(r.template_id) } : undefined, items, conductor_id: conductor || undefined, answers, findings,
      legacy: { template_id: str(r.template_id), stored_score: typeof r.score === 'number' ? r.score : null, not_scored: notScored || undefined },
    }),
  };
}

export function planMigration(input: MigrationInput): MigrationPlan {
  const existing = new Set(input.existingIds ?? []);
  const ctx: Ctx = { templates: input.templates ?? {}, people: input.people ?? [], now: input.now };
  const toCreate: Candidate[] = [];
  const skipped: MigrationPlan['skipped'] = [];
  let already = 0;
  const run = (source: LegacySource, rows: Row[], build: (r: Row, c: Ctx) => Built | { skip: string }) => {
    for (const r of rows ?? []) {
      const id = str(r?.id);
      const ref = `${source}/${id || '?'}`;
      if (!id) { skipped.push({ ref, reason: 'no id' }); continue; }
      if (r.number) continue; // already a numbered record of the new system
      if (existing.has(targetIdOf(source, id))) { already++; continue; }
      const b = build(r, ctx);
      if ('skip' in b) skipped.push({ ref, reason: b.skip });
      else toCreate.push({ source, legacyId: id, ref, targetId: targetIdOf(source, id), ...b });
    }
  };
  run('inspections', input.inspections, fromInspection);
  run('audits', input.audits, fromAudit);
  run('checklist_runs', input.runs, fromRun);
  toCreate.sort((a, b) => (a.sortKey || '\uffff').localeCompare(b.sortKey || '\uffff') || a.ref.localeCompare(b.ref));
  const counts: Record<Kind, number> = { inspection: 0, audit: 0, quick: 0 };
  const moves: Record<string, number> = {};
  for (const c of toCreate) { counts[c.kind]++; const k = `${c.source}: ${c.legacyStatus} -> ${c.stage}`; moves[k] = (moves[k] ?? 0) + 1; }
  return { toCreate, alreadyCopied: already, skipped, warnings: toCreate.flatMap(c => c.warnings.map(warning => ({ ref: c.ref, warning }))), counts, moves };
}

/** The numbered copy, and its counter value. The old dates are kept as the database's own timestamps. */
export function buildMigrated(
  c: Candidate,
  a: { orgId: string; importer: ActorLike; year: number; n: number; now: number },
): { inspection: Record<string, unknown>; counter: { org_id: string; year: number; value: number } } {
  const d = c.draft as Record<string, any>;
  const stage = c.stage;
  const when = Number.isFinite(c.whenMs) ? c.whenMs : (Number.isFinite(c.createdMs) ? c.createdMs : a.now);
  const created = Number.isFinite(c.createdMs) ? c.createdMs : when;
  const conductor = (d.conductor_id as string) || a.importer.id;
  const rec: Record<string, unknown> = {
    ...d,
    conductor_id: conductor, creator_id: conductor, org_id: a.orgId, status: stage,
    number: formatNumber(c.kind, a.year, a.n), inspection_year: a.year,
    history: [{
      action: 'migrate', from: stage, stage, user_id: a.importer.id, user_name: a.importer.name || a.importer.id, role: a.importer.role,
      timestamp: new Date(a.now).toISOString(),
      note: `Moved from the old system (${c.ref}, status "${c.legacyStatus}"). What happened to it before is in the old record.`.slice(0, MAX.note),
    }],
    stage_times: { [stage]: tsMarker(when) }, last_transition_at: tsMarker(when), created_at: tsMarker(created), updated_at: SERVER_TIME,
    legacy_id: c.legacyId, legacy_status: c.legacyStatus, legacy_source: c.source, migrated_at: SERVER_TIME, migrated_by: a.importer.id,
    ...(c.legacyNumber ? { legacy_number: c.legacyNumber } : {}),
  };
  if (stage === 'submitted' || stage === 'closed') {
    rec.score = { ...scoreInspection(d.items ?? [], d.answers ?? {}) };
    rec.submission = { by: conductor, at: tsMarker(when) };
  }
  if (stage === 'closed') rec.closure = { by: a.importer.id, at: tsMarker(when), note: 'Closed in the old system; recorded by the move.' };
  return { inspection: clean(rec), counter: { org_id: a.orgId, year: a.year, value: a.n } };
}
