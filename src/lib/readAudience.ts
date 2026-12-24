// Reading that is narrower than "every member of the organisation". firestore.rules says the same (tests/rules.isolation.test.ts and
// tests/lock.rules.sim.test.ts prove the two agree, for every role); the loader uses this table so a role is never asked for what
// the database would refuse. Role lists live in lib/shared/roles.ts.
import { APPROVERS, REVIEWERS, hasRole } from './shared/roles';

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
