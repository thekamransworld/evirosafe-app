// Personal injury details (who was injured, how, what treatment) are kept OUT of the report. They are moved into a
// separate document, with the same id as the report, that only HSE staff, the reporter and the investigator of that
// report can read. Pure: no Firebase.

import { PRIVATE_DETAIL_KEYS, PRIVATE_READER_ROLES } from './model';

export type Injury = Record<string, string>;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Takes the injury fields out of `content.details`. Returns a new content (the input is not changed) and the injury
 * map, or null when the report has none. A field that is present but empty counts: the private document exists for
 * every report that has an injury section, so who may see it never depends on what was typed.
 */
export function splitPrivate<T extends Record<string, unknown>>(content: T): { content: T; injury: Injury | null } {
  const details = content.details;
  if (!isMap(details)) return { content, injury: null };
  const rest: Record<string, unknown> = {};
  const injury: Injury = {};
  let found = false;
  for (const [k, v] of Object.entries(details)) {
    if ((PRIVATE_DETAIL_KEYS as readonly string[]).includes(k)) {
      found = true;
      if (v !== undefined && v !== null) injury[k] = String(v);
    } else rest[k] = v;
  }
  if (!found || Object.keys(injury).length === 0) return found ? { content: { ...content, details: rest }, injury: null } : { content, injury: null };
  return { content: { ...content, details: rest }, injury };
}

/** The private document. Its id is the report's id. */
export function buildPrivateDoc(a: { orgId: string; projectId: string; reportId: string; reporterId: string; injury: Injury }) {
  return { org_id: a.orgId, project_id: a.projectId, report_id: a.reportId, reporter_id: a.reporterId, injury: { ...a.injury } };
}

/** Whether this person may read a report's private document (the database decides for real; this saves a refused request). */
export function canSeeInjury(report: { reporter_id?: string; investigator_id?: string }, actor: { id: string; role: string } | null | undefined): boolean {
  if (!actor) return false;
  if ((PRIVATE_READER_ROLES as readonly string[]).includes(actor.role)) return true;
  return !!actor.id && (report.reporter_id === actor.id || report.investigator_id === actor.id);
}

/** The injury fields, in reading order, with the form's and the wizard's names for the same thing folded together. */
export function injuryRows(source: Record<string, unknown> | null | undefined): Array<{ label: string; value: string }> {
  const s = source ?? {};
  const pick = (...keys: string[]) => keys.map(k => s[k]).find(v => typeof v === 'string' && v.trim() !== '') as string | undefined;
  const rows: Array<[string, string | undefined]> = [
    ['Injured person', pick('person_name', 'injured_person')],
    ['Designation', pick('designation')],
    ['Nature of injury', pick('nature_of_injury', 'injury_type')],
    ['Body part affected', pick('body_part_affected', 'body_part')],
    ['Treatment given', pick('treatment_given')],
  ];
  return rows.filter((r): r is [string, string] => r[1] !== undefined).map(([label, value]) => ({ label, value: value.trim() }));
}
