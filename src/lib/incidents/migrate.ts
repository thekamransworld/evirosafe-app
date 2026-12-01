// The one-off UPGRADE of reports made before the new incident system. Pure: no Firebase, no clock.
//
// An old report is upgraded IN PLACE: it keeps every field it has, and gains a number (INC-YYYY-NNNN, oldest
// first), a first history entry saying it was upgraded, and server-stamped times. Nothing else changes: not its
// status, not its text, not its audit trail. scripts/upgrade-incidents.mjs does a dry run by default.

import { formatNumber } from '../shared/counters';
import { SERVER_TIME } from '../shared/writes';
import { MAX, STAGES, type Stage } from './model';
import type { ActorLike } from './engine';

export interface UpgradeCandidate {
  /** The existing document id. */
  id: string;
  ref: string;
  status: Stage;
  /** Oldest first, so the new numbers follow the order the reports were made. */
  sortKey: string;
  /** No project: only administrators will see it. */
  noProject: boolean;
  warnings: string[];
}

export interface UpgradePlan {
  toUpgrade: UpgradeCandidate[];
  alreadyUpgraded: number;
  skipped: Array<{ ref: string; reason: string }>;
  warnings: Array<{ ref: string; warning: string }>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const present = (v: unknown) => v !== undefined && v !== null;

/**
 * The old system named every report rep_ plus the time in milliseconds when it was made, and never stored a
 * creation time. That id is the best record of when a report was made, so it orders the numbering. Returns an ISO
 * time (UTC, so the order never depends on the time zone of the computer running the upgrade), or '' if the id
 * is not of that kind.
 */
export function idTime(id: string): string {
  const m = /^rep_(\d{12,14})$/.exec(id);
  if (!m) return '';
  return new Date(Number(m[1])).toISOString();
}

/** A creation time if the report has one, then the id's time, then the reported time, then when it happened. */
export const sortKeyOf = (r: Record<string, any>): string =>
  str(r.created_at) || idTime(str(r.id)) || str(r.reported_at) || str(r.occurred_at);

/** Fields the upgrade adds. A report that already has one of them keeps nothing of it: the new value replaces it. */
const REPLACED_IF_PRESENT = ['stage_times', 'last_transition_at', 'updated_at'] as const;

export function planUpgrade(reports: Array<Record<string, any>>): UpgradePlan {
  const toUpgrade: UpgradeCandidate[] = [];
  const skipped: UpgradePlan['skipped'] = [];
  let already = 0;
  for (const r of reports) {
    const id = str(r.id);
    const ref = `reports/${id || '?'}`;
    if (!id) { skipped.push({ ref, reason: 'no id' }); continue; }
    if (r.number) { already++; continue; }
    if (!(STAGES as readonly string[]).includes(r.status)) { skipped.push({ ref, reason: `status "${r.status}" is not one the new system knows` }); continue; }
    // The database lets the upgrade write a history of exactly one entry. An existing history would be lost, so
    // such a report is left alone for a person to look at.
    const h = r.history;
    if (Array.isArray(h) ? h.length > 0 : present(h)) { skipped.push({ ref, reason: 'it already has a "history" field, which the upgrade would replace' }); continue; }
    const warnings: string[] = [];
    const noProject = !str(r.project_id);
    if (noProject) warnings.push('has no project: only administrators will see it');
    if (!str(r.reporter_id) && !str(r.creator_id)) warnings.push('has no reporter recorded: nobody will count as the reporter for the segregation rules');
    for (const k of REPLACED_IF_PRESENT) if (present(r[k])) warnings.push(`has its own "${k}", which the upgrade replaces`);
    toUpgrade.push({ id, ref, status: r.status as Stage, sortKey: sortKeyOf(r), noProject, warnings });
  }
  toUpgrade.sort((a, b) => (a.sortKey || '\uffff').localeCompare(b.sortKey || '\uffff') || a.id.localeCompare(b.id));
  return { toUpgrade, alreadyUpgraded: already, skipped, warnings: toUpgrade.flatMap(c => c.warnings.map(w => ({ ref: c.ref, warning: w }))) };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The fields to add to the old report, and its counter value. */
export function buildUpgrade(
  c: Pick<UpgradeCandidate, 'status'>,
  a: { orgId: string; importer: ActorLike; year: number; n: number; now: number },
): { update: Record<string, unknown>; counter: { org_id: string; year: number; value: number } } {
  const update: Record<string, unknown> = {
    number: formatNumber('inc', a.year, a.n),
    report_year: a.year,
    upgraded: true,
    history: [{
      action: 'upgrade', from: c.status, stage: c.status,
      user_id: a.importer.id, user_name: a.importer.name || a.importer.id, role: a.importer.role, timestamp: iso(a.now),
      note: 'Upgraded from the old incident system. Earlier activity is in its audit trail.'.slice(0, MAX.note),
    }],
    stage_times: { [c.status]: SERVER_TIME },
    last_transition_at: SERVER_TIME,
    updated_at: SERVER_TIME,
  };
  return { update, counter: { org_id: a.orgId, year: a.year, value: a.n } };
}
