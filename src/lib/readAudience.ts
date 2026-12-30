// Reading that is narrower than "every member of the organisation". firestore.rules says the same (tests/rules.isolation.test.ts and
// tests/lock.rules.sim.test.ts prove the two agree, for every role); the loader uses this table so a role is never asked for what
// the database would refuse. Role lists live in lib/shared/roles.ts.
import { APPROVERS, OVERRIDERS, REVIEWERS, STAFF, hasRole } from './shared/roles';

export type Audience = 'reviewers' | 'approvers';
export const AUDIENCES: Readonly<Record<Audience, readonly string[]>> = { reviewers: REVIEWERS, approvers: APPROVERS };

/**
 * Collection -> who may read it. Every collection not listed is read by every member of the organisation (and by the project rule
 * where its documents carry a project_id).
 */
export const NARROWED_READS: Readonly<Record<string, Audience>> = {
  // personal data and legal registers: the people who write them
  data_breaches: 'approvers',
  dsar_requests: 'approvers',
  processing_activities: 'approvers',
  retention_policies: 'approvers',
  // health, legal, root-cause and activity records: staff who review, not workers or client viewers
  ffd_assessments: 'reviewers',
  legal_compliance_items: 'reviewers',
  compliance_tracking: 'reviewers',
  rca_records: 'reviewers',
  audit_logs: 'reviewers',
};

/** May someone with `role` read `collection`? (A role the lists do not know, or no role, may read only what everyone may.) */
export const mayLoad = (role: string | null | undefined, collection: string): boolean => {
  const audience = NARROWED_READS[collection];
  return !audience || hasRole(AUDIENCES[audience], role);
};

// ─── collections a role reads only a part of ───────────────────────────────

/** Everyone but the administrators reads the projects they are assigned to, one at a time: the rules refuse them a list. */
export const readsAssignedProjectsOnly = (role: string | null | undefined): boolean => !hasRole(OVERRIDERS, role);

/**
 * Someone who is not staff (a client viewer) reads only their own training records. Staff read the organisation's: a
 * worker activating a permit has its team's certificates checked on their own device.
 */
export const readsOwnTrainingOnly = (role: string | null | undefined): boolean => !hasRole(STAFF, role);

/**
 * The assigned projects, read by ID. One the database refuses or does not hold is left out. If none can be read, the
 * built-in sample projects with those IDs stand in (a new, empty database), never any other.
 */
export async function assignedProjects<P extends { id: string }>(
  ids: readonly string[], read: (id: string) => Promise<P | null>, samples: readonly P[],
): Promise<P[]> {
  const found = await Promise.all(ids.map(id => read(id).catch(() => null)));
  const mine = found.filter(Boolean) as P[];
  return mine.length ? mine : samples.filter(p => ids.includes(p.id));
}
