// The single table of truth for INCIDENT REPORTS (the `reports` collection): stages, steps, who may do each,
// the segregation rules, and the fields each step records.
//
// Everything that decides "who may do what, from which stage, to which stage" lives HERE and nowhere else:
// the screens read it to draw buttons, the engine reads it to validate a step, and
// scripts/incidents-rules-lib.mjs reads it to generate the Firestore rules.
//
// Keep this file free of imports from the app: it must load in plain Node (esbuild).

import {
  APPROVERS, HSE_STAFF, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, REVIEWERS, STAFF, type Role,
} from '../shared/roles';
import type { CounterSpec } from '../shared/counters';

export { APPROVERS, HSE_STAFF, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, REVIEWERS, STAFF };
export type { Role };

// ─── Stages ───────────────────────────────────────────────────────────────
// 'draft', 'submitted', 'under_review' and 'closed' are the four values reports have always had; the rest are new.

export const STAGES = ['draft', 'submitted', 'under_review', 'investigation', 'pending_closure', 'closed', 'cancelled'] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  under_review: 'Under review',
  investigation: 'Investigation',
  pending_closure: 'Awaiting closure',
  closed: 'Closed',
  cancelled: 'Cancelled',
};

export const STAGE_HELP: Record<Stage, string> = {
  draft: 'Not yet submitted. Only the person who started it can submit or withdraw it.',
  submitted: 'Reported. An HSE reviewer, who is not the reporter, takes it for review.',
  under_review: 'An HSE reviewer is triaging it: classification, actual and potential severity, and who investigates.',
  investigation: 'The assigned investigator finds the cause. Above the severity threshold a root-cause analysis (RCA) is required.',
  pending_closure: 'Investigation done. An approver closes it once every linked action is verified.',
  closed: 'Closed. An approver can reopen it with a written reason.',
  cancelled: 'Cancelled with a reason. A submitted report is never deleted.',
};

export const TERMINAL_STAGES: readonly Stage[] = ['closed', 'cancelled'];
/**
 * Reports in these stages are left out of statistics (KPIs, trends, dashboards): a draft is not reported yet, and a
 * cancelled report was withdrawn or made in error. They stay in the register and in exports.
 */
export const NOT_COUNTED_STAGES: readonly Stage[] = ['draft', 'cancelled'];
export const countsInStatistics = (r: { status?: unknown } | null | undefined): boolean =>
  !(NOT_COUNTED_STAGES as readonly unknown[]).includes(r?.status);
/** Stages in which the report is still being worked on. */
export const OPEN_STAGES: readonly Stage[] = ['draft', 'submitted', 'under_review', 'investigation', 'pending_closure'];

// ─── Types, classification and severity ───────────────────────────────────

/** Report types that are observations, not incidents: they need no triage or investigation, only filing. */
export const NON_INCIDENT_TYPES = ['Leadership Event', 'Positive Observation'] as const;

export const CLASSIFICATIONS = ['To Be Determined', 'Minor', 'Moderate', 'Major', 'Fatal'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const ROOT_CAUSES = ['Human Error', 'Equipment Failure', 'Process Deficiency', 'Environment', 'Other'] as const;

/** Actual and potential severity use the same 1 to 5 consequence scale as the risk matrix. */
export const SEVERITY_MIN = 1;
export const SEVERITY_MAX = 5;
export const SEVERITY_LABEL: Record<number, string> = { 1: '1 Negligible', 2: '2 Minor', 3: '3 Moderate', 4: '4 Major', 5: '5 Catastrophic' };

/**
 * DEFAULT: a root-cause analysis is required when the actual or the potential severity is at or above this, or
 * when the classification is Major or Fatal. Confirm against the client's procedure.
 */
export const RCA_SEVERITY_THRESHOLD = 4;
export const RCA_CLASSIFICATIONS: readonly Classification[] = ['Major', 'Fatal'];

export const rcaRequired = (actual: number, potential: number, classification: string): boolean =>
  actual >= RCA_SEVERITY_THRESHOLD || potential >= RCA_SEVERITY_THRESHOLD || (RCA_CLASSIFICATIONS as readonly string[]).includes(classification);

// ─── Steps ────────────────────────────────────────────────────────────────

export type StepId =
  | 'submit' | 'start_review' | 'assign_investigation' | 'reassign_investigator' | 'complete_investigation'
  | 'send_back_investigation' | 'close' | 'file_record' | 'reopen' | 'withdraw' | 'cancel' | 'add_note' | 'acknowledge';

/**
 * any           anyone whose role is allowed
 * reporter      the person who reported it
 * reviewer      NOT the reporter (segregation: you cannot triage your own report)
 * investigator  the assigned investigator, or an approver
 * closer        an approver who is NOT the reporter and did NOT record the investigation
 * Administrators (OVERRIDERS) can do a reporter / reviewer / closer step they are not entitled to, but only with a
 * written justification, which is recorded and flagged in the history.
 */
export type ActorRule = 'any' | 'reporter' | 'reviewer' | 'investigator' | 'closer';
export type Tone = 'primary' | 'neutral' | 'warning' | 'danger';

/** The signed record a step stamps, and the fields in it. */
export type RecordName = 'triage' | 'investigation' | 'closure';

export interface StepDef {
  id: StepId;
  label: string;
  from: readonly Stage[];
  /** The stage it moves to, or 'SAME' for a step that leaves the stage as it is. */
  to: Stage | 'SAME';
  roles: readonly Role[];
  actor: ActorRule;
  /** A written note (the history note) is mandatory. */
  reason: boolean;
  /** Shortest acceptable note; defaults to MIN_REASON_CHARS. */
  minNote?: number;
  tone: Tone;
  /** Top-level fields this step may change besides the standard ones. */
  writes: readonly string[];
  /** Fields that must actually change in this step. */
  requiredWrites?: readonly string[];
  record?: RecordName;
  /** The step adds exactly one entry, made by the person acting, to this list. */
  append?: { field: 'acknowledgements'; keys: readonly string[] };
  /** Only for these report types / not for these report types. */
  onlyTypes?: readonly string[];
  exceptTypes?: readonly string[];
}

/** The investigation summary (the note of "Complete investigation") must say something. */
export const MIN_SUMMARY_CHARS = 20;

const NOT_FINISHED: readonly Stage[] = ['submitted', 'under_review', 'investigation', 'pending_closure'];

export const STEPS: Record<StepId, StepDef> = {
  submit: {
    id: 'submit', label: 'Submit report', from: ['draft'], to: 'submitted',
    roles: STAFF, actor: 'reporter', reason: false, tone: 'primary', writes: [],
  },
  start_review: {
    id: 'start_review', label: 'Take for review', from: ['submitted'], to: 'under_review',
    roles: HSE_STAFF, actor: 'reviewer', reason: false, tone: 'primary', writes: [], exceptTypes: NON_INCIDENT_TYPES,
  },
  assign_investigation: {
    id: 'assign_investigation', label: 'Classify and assign investigator', from: ['under_review'], to: 'investigation',
    roles: HSE_STAFF, actor: 'reviewer', reason: false, tone: 'primary',
    writes: ['triage', 'classification', 'investigator_id'], requiredWrites: ['investigator_id'], record: 'triage', exceptTypes: NON_INCIDENT_TYPES,
  },
  reassign_investigator: {
    id: 'reassign_investigator', label: 'Change investigator', from: ['investigation'], to: 'SAME',
    roles: HSE_STAFF, actor: 'any', reason: true, tone: 'warning', writes: ['investigator_id'], requiredWrites: ['investigator_id'],
  },
  complete_investigation: {
    id: 'complete_investigation', label: 'Complete investigation', from: ['investigation'], to: 'pending_closure',
    roles: REVIEWERS, actor: 'investigator', reason: true, minNote: MIN_SUMMARY_CHARS, tone: 'primary',
    writes: ['investigation', 'root_cause'], record: 'investigation',
  },
  send_back_investigation: {
    id: 'send_back_investigation', label: 'Send back to investigation', from: ['pending_closure'], to: 'investigation',
    roles: APPROVERS, actor: 'any', reason: true, tone: 'warning', writes: [],
  },
  close: {
    id: 'close', label: 'Close incident', from: ['pending_closure'], to: 'closed',
    roles: APPROVERS, actor: 'closer', reason: true, tone: 'primary', writes: ['closure'], record: 'closure',
  },
  file_record: {
    id: 'file_record', label: 'File for the record', from: ['submitted'], to: 'closed',
    roles: HSE_STAFF, actor: 'reviewer', reason: true, tone: 'primary', writes: ['closure'], record: 'closure', onlyTypes: NON_INCIDENT_TYPES,
  },
  reopen: {
    id: 'reopen', label: 'Reopen', from: ['closed'], to: 'investigation',
    roles: APPROVERS, actor: 'any', reason: true, tone: 'warning', writes: [],
  },
  withdraw: {
    id: 'withdraw', label: 'Withdraw (reported in error)', from: ['draft', 'submitted'], to: 'cancelled',
    roles: STAFF, actor: 'reporter', reason: true, tone: 'neutral', writes: [],
  },
  cancel: {
    id: 'cancel', label: 'Cancel', from: NOT_FINISHED, to: 'cancelled',
    roles: APPROVERS, actor: 'any', reason: true, tone: 'danger', writes: [],
  },
  acknowledge: {
    id: 'acknowledge', label: 'Acknowledge receipt', from: ['submitted', 'under_review', 'investigation', 'pending_closure', 'closed'], to: 'SAME',
    roles: STAFF, actor: 'any', reason: false, tone: 'neutral', writes: ['acknowledgements'],
    append: { field: 'acknowledgements', keys: ['user_id', 'acknowledged_at'] },
  },
  add_note: {
    id: 'add_note', label: 'Add note', from: ['draft', 'submitted', 'under_review', 'investigation', 'pending_closure', 'closed'], to: 'SAME',
    roles: STAFF, actor: 'any', reason: true, tone: 'neutral', writes: [],
  },
};

export const targetStage = (def: StepDef, from: Stage): Stage => (def.to === 'SAME' ? from : def.to);

/** Is this step available for this report type at all? */
export const stepAppliesToType = (def: StepDef, type: string): boolean =>
  (!def.onlyTypes || def.onlyTypes.includes(type)) && !(def.exceptTypes && def.exceptTypes.includes(type));

// ─── Records and the fields a step writes ─────────────────────────────────

export const MAX = { note: 1000, summary: 4000, description: 8000, id: 128, text: 2000, list: 50, injury: 500 } as const;

/** The shape of each signed record, field by field. The rules generator turns this into rules. */
export const RECORD_FIELDS: Record<RecordName, Record<string, { kind: 'enum' | 'int' | 'bool' | 'text' | 'id'; values?: readonly string[]; min?: number; max?: number; optional?: boolean; maxLen?: number }>> = {
  triage: {
    classification: { kind: 'enum', values: CLASSIFICATIONS },
    actual_severity: { kind: 'int', min: SEVERITY_MIN, max: SEVERITY_MAX },
    potential_severity: { kind: 'int', min: SEVERITY_MIN, max: SEVERITY_MAX },
    rca_required: { kind: 'bool' },
  },
  investigation: {
    summary: { kind: 'text', maxLen: MAX.summary },
    rca_id: { kind: 'id', optional: true },
  },
  closure: { note: { kind: 'text', maxLen: MAX.note } },
};

export const FIELD_SPECS = {
  investigator_id: { kind: 'id' },
  classification: { kind: 'enum', values: CLASSIFICATIONS },
  root_cause: { kind: 'enum', values: ROOT_CAUSES },
} as const;

export const HISTORY_KEYS = [
  'action', 'from', 'stage', 'user_id', 'user_name', 'role', 'timestamp', 'note', 'override', 'justification', 'changes',
] as const;

export const COMMON_TRANSITION_KEYS = ['status', 'history', 'last_transition_at', 'stage_times', 'updated_at'] as const;

// ─── Contract with the database ───────────────────────────────────────────

/** Numbers: INC-YYYY-NNNN, one counter per organisation per year. Read by the rules generator. */
export const COUNTER: CounterSpec = { kind: 'inc', prefix: 'INC', roles: STAFF };

export const CREATE_STAGES: readonly Stage[] = ['draft', 'submitted'];

/** The report types, as the wizard offers them. */
export const REPORT_TYPES = [
  'Incident', 'Accident', 'Near Miss', 'Unsafe Act', 'Unsafe Condition', 'First Aid Case (FAC)', 'Medical Treatment Case (MTC)',
  'Lost Time Injury (LTI)', 'Restricted Work Case (RWC)', 'Property / Asset Damage', 'Environmental Incident', 'Fire Event',
  'Leadership Event', 'Positive Observation',
] as const;

/** The fields the reporting forms produce. The database accepts these on a new report, and no others. */
export const CONTENT_KEYS = [
  'type', 'project_id', 'occurred_at', 'location', 'description', 'evidence_urls', 'risk_pre_control', 'work_related',
  'impacted_party', 'conditions', 'immediate_actions', 'further_corrective_action_required', 'details', 'distribution',
  'identification', 'classification_codes', 'ai_evidence_summary', 'ai_suggested_evidence', 'witnesses', 'timeline',
  'classification', 'costs', 'compliance', 'root_cause', 'lessons_learned', 'prevention_strategy', 'reported_at',
] as const;

/** Of those, the ones a new report must carry. */
export const CONTENT_REQUIRED = ['type', 'project_id', 'occurred_at', 'location', 'description', 'details'] as const;

/** Optional content fields by kind, so the create rule can check them. */
export const OPTIONAL_STRINGS = ['conditions', 'immediate_actions', 'lessons_learned', 'prevention_strategy', 'ai_evidence_summary', 'reported_at'] as const;
export const OPTIONAL_BOOLS = ['work_related', 'further_corrective_action_required'] as const;

/** Lists that hold maps or strings, with the most entries a report may carry. */
export const LIST_KEYS = ['evidence_urls', 'witnesses', 'timeline'] as const;
/** Lists that only need to be lists (they are short in practice). */
export const PLAIN_LIST_KEYS = ['impacted_party', 'classification_codes', 'ai_suggested_evidence'] as const;
export const MAP_KEYS = ['location', 'risk_pre_control', 'details', 'distribution', 'identification', 'costs', 'compliance'] as const;

export const CREATE_KEYS = [
  ...CONTENT_KEYS, 'org_id', 'creator_id', 'reporter_id', 'status', 'number', 'report_year', 'capa', 'acknowledgements',
  'history', 'stage_times', 'last_transition_at', 'updated_at',
] as const;
export const CREATE_REQUIRED = [
  ...CONTENT_REQUIRED, 'org_id', 'creator_id', 'reporter_id', 'status', 'number', 'report_year', 'history', 'stage_times',
  'last_transition_at', 'updated_at',
] as const;

/** An old report is upgraded in place by an administrator: only these fields may change, and only to add the new ones. */
export const UPGRADE_KEYS = ['number', 'report_year', 'history', 'stage_times', 'last_transition_at', 'updated_at', 'upgraded'] as const;
export const UPGRADE_ROLES: readonly Role[] = OVERRIDERS;

/** Who may delete: nobody, except the person who started a report that is still a draft. */
export const DELETE_STAGES: readonly Stage[] = ['draft'];

// ─── Who is told ──────────────────────────────────────────────────────────

export type Audience = 'reporter' | 'hse_managers' | 'investigator' | 'previous_investigator';
export const AUDIENCE_LABEL: Record<Audience, string> = {
  reporter: 'the person who reported it',
  hse_managers: 'the HSE managers of the project',
  investigator: 'the assigned investigator',
  previous_investigator: 'the previous investigator (when it changed)',
};

export type NotifyStep = StepId | 'create';

/** Who hears about each step. Never the person who did it; only active people of the organisation. */
export const NOTIFY: Record<NotifyStep, readonly Audience[]> = {
  create: ['hse_managers'],
  submit: ['hse_managers'],
  start_review: ['reporter'],
  assign_investigation: ['reporter', 'investigator'],
  reassign_investigator: ['investigator', 'previous_investigator'],
  complete_investigation: ['hse_managers'],
  send_back_investigation: ['investigator'],
  close: ['reporter', 'investigator'],
  file_record: ['reporter'],
  reopen: ['reporter', 'investigator', 'hse_managers'],
  withdraw: ['hse_managers'],
  cancel: ['reporter', 'investigator'],
  add_note: ['reporter', 'investigator'],
  acknowledge: [],
};

// ─── private injury details ───────────────────────────────────────────────

/** Who was injured and how is personal data. It lives in its own document, with the same id as its report. */
export const PRIVATE_COLLECTION = 'report_private';
/**
 * The report form's and the guided wizard's fields that hold who was injured and how. They are taken out of a new
 * report's `details` and put in the private document; the rules refuse a new report that still carries them.
 */
export const PRIVATE_DETAIL_KEYS = [
  'person_name', 'designation', 'nature_of_injury', 'body_part_affected', 'treatment_given', // the report form
  'injured_person', 'injury_type', 'body_part', // the guided wizard
] as const;
export type PrivateDetailKey = (typeof PRIVATE_DETAIL_KEYS)[number];
/** The private document's own fields. */
export const PRIVATE_DOC_KEYS = ['org_id', 'project_id', 'report_id', 'reporter_id', 'injury'] as const;
/** Who may read it, besides the reporter and the investigator of that report. */
export const PRIVATE_READER_ROLES: readonly Role[] = HSE_STAFF;
/** The report types whose form has an injury section (the ones that get a private injury document). */
export const INJURY_TYPES: readonly string[] = [
  'First Aid Case (FAC)', 'Medical Treatment Case (MTC)', 'Lost Time Injury (LTI)', 'Restricted Work Case (RWC)', 'Accident', 'Incident',
];
