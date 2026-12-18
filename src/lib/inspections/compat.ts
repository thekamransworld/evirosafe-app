// How the screens outside the inspections module (KPI, statistics, the data export, the certified profile, the project
// timeline) read inspection records, now that the collection holds two shapes: the old one (Title Case status, no number)
// and the numbered system's. Pure functions, no React.
//
// Rules this file keeps: an old record that has been copied by the upgrade is left out (the copy counts, or it would count
// twice); only inspections count in the KPI and the statistics (audits and quick checks live in the same collection now but
// never were part of those figures); an old record counts as done exactly as it always did on each screen; a numbered one
// when it is closed; a cancelled numbered one is not an inspection that was missed.
import { KIND_LABEL, STAGE_LABEL, type Kind, type Stage } from './model';
import { isLegacyRecord, splitRecords } from './ui';
import type { InspectionDoc } from './engine';

export type Rec = { id?: string; number?: unknown; kind?: string; status?: unknown; [key: string]: any };
const old = (r: Rec) => isLegacyRecord(r as never);

/** A time in any shape the database or the old screens produced (Timestamp, Date, ISO text, milliseconds), as ms or null. */
export function toMs(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) { const t = v.getTime(); return Number.isNaN(t) ? null : t; }
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
  const o = v as { toMillis?: () => number; seconds?: number };
  if (typeof o.toMillis === 'function') { const t = o.toMillis(); return Number.isFinite(t) ? t : null; }
  if (typeof o.seconds === 'number') return o.seconds * 1000;
  return null;
}
export const createdMs = (r: Rec): number | null => toMs(r.created_at);

/** The records to count: every numbered record and the old ones nobody has upgraded. */
export function countable(list: Rec[]): Rec[] {
  const s = splitRecords((list ?? []) as InspectionDoc[]) as unknown as { records: Rec[]; legacy: Rec[] };
  return [...s.records, ...s.legacy];
}
export const isInspection = (r: Rec): boolean => old(r) || r.kind === 'inspection';
/** Finished. `oldDone` is the set of old statuses a screen has always counted. */
export const isDone = (r: Rec, oldDone: readonly string[] = ['Closed']): boolean => (old(r) ? oldDone.includes(String(r.status)) : r.status === 'closed');

/** KPI: closed inspections (an old record counts when its status is Closed, as before). */
export const closedInspections = (list: Rec[]): number => countable(list).filter(r => isInspection(r) && isDone(r)).length;

/** Statistics: how many inspections are done out of all that count (an old one is done when Approved or Closed). */
export function inspectionCompletion(list: Rec[]): { done: number; total: number } {
  const mine = countable(list).filter(r => isInspection(r) && (old(r) || r.status !== 'cancelled'));
  return { done: mine.filter(r => isDone(r, ['Approved', 'Closed'])).length, total: mine.length };
}
/** Statistics: inspections created in a month (0 to 11) of a year. */
export function inspectionsInMonth(list: Rec[], month: number, year: number): number {
  return countable(list).filter(r => {
    if (!isInspection(r) || (!old(r) && r.status === 'cancelled')) return false;
    const t = createdMs(r);
    if (t === null) return false;
    const d = new Date(t);
    return d.getMonth() === month && d.getFullYear() === year;
  }).length;
}

/** Profile: who carried it out (the old field that nothing ever wrote, or the numbered conductor). */
export const conductedBy = (r: Rec): string | null => ((old(r) ? r.conducted_by_id : r.conductor_id) as string | undefined) ?? null;
/** Profile: inspections a person carried out: old ones as before, numbered ones once handed in (submitted or closed). */
export const conductedCount = (list: Rec[], userId: string): number => countable(list)
  .filter(r => isInspection(r) && conductedBy(r) === userId && (old(r) || r.status === 'submitted' || r.status === 'closed')).length;

export interface ExportRow { id: string; number: string; kind: string; title: string; status: string; created_at: string; project_id: string; score: number | '' }
/** Export: one row per record, of every kind, with the number, the kind and the score a numbered record has. */
export function exportRow(r: Rec): ExportRow {
  const ms = createdMs(r);
  const numbered = !old(r);
  return {
    id: String(r.id ?? ''),
    number: numbered ? String(r.number) : '',
    kind: numbered ? KIND_LABEL[r.kind as Kind] ?? String(r.kind ?? '') : 'Inspection',
    title: String(r.title ?? ''),
    status: numbered ? STAGE_LABEL[r.status as Stage] ?? String(r.status ?? '') : String(r.status ?? ''),
    created_at: ms === null ? '' : new Date(ms).toISOString(),
    project_id: String(r.project_id ?? ''),
    score: numbered && r.score && typeof r.score.percent === 'number' ? r.score.percent : '',
  };
}

/** Project timeline: the line one record adds. `now` stands in for a record with no date of its own. */
export function timelineEntry(r: Rec, now: Date = new Date()): { title: string; description: string; timestamp: string; status: string; responsibleId: string | undefined } {
  if (old(r)) {
    return { title: `${r.type} Inspection`, description: r.overall_comments || 'Inspection completed', timestamp: r.schedule_at || now.toISOString(), status: String(r.status ?? ''), responsibleId: r.person_responsible_id };
  }
  const ms = toMs(r.last_transition_at) ?? createdMs(r);
  return {
    title: `${r.number} ${r.title ?? ''}`.trim(),
    description: `${KIND_LABEL[r.kind as Kind] ?? 'Inspection'}: ${STAGE_LABEL[r.status as Stage] ?? String(r.status ?? '')}`,
    timestamp: new Date(ms ?? now.getTime()).toISOString(),
    status: r.status === 'closed' ? 'completed' : (STAGE_LABEL[r.status as Stage] ?? String(r.status ?? '')).toLowerCase(),
    responsibleId: r.conductor_id as string | undefined,
  };
}
