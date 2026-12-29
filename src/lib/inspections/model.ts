// The single table of truth for INSPECTIONS, AUDITS and QUICK CHECKS (the `inspections` collection): the kinds, the
// stages, the steps, who may do each, the segregation rule, what must be true before a step (the gates), how a score
// is made and how the numbers are written.
//
// Everything that decides "who may do what, from which stage, to which stage" lives HERE and nowhere else: the
// screens read it to draw buttons, the engine reads it to check a step, and the rules generator (a later delivery)
// reads it to produce the Firestore rules.
//
// THIS IS THE DECISION LAYER AND THE WRITE PLANS. Nothing in the app reads it yet; docs/INSPECTIONS_SYSTEM.md lists
// what is not built (the database rules, the service, the screens, the move of old records).
//
// Keep this file free of imports from the app: it must load in plain Node (esbuild).

import {
  APPROVERS, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, REVIEWERS, STAFF, type Role,
} from '../shared/roles';

export { APPROVERS, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, OVERRIDERS, REVIEWERS, STAFF };
export type { Role };

// ─── Kinds ────────────────────────────────────────────────────────────────

/**
 * THE go-live switch. While false the old Inspections screen is live and `firestore.rules` keeps the interim role lock on
 * `inspections`. Setting it to true is the whole code change of go-live: the numbered screens replace the old one
 * (src/lib/inspections/flag.ts) and `npm run gen:rules` swaps the interim lock for the generated INSPECTIONS rules. Do it
 * only after the counters are deployed and the old records are moved (docs/INSPECTIONS_SYSTEM.md, "Go-live order").
 */
export const GO_LIVE: boolean = false;

export const KINDS = ['inspection', 'audit', 'quick'] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_LABEL: Record<Kind, string> = { inspection: 'Inspection', audit: 'Audit', quick: 'Quick check' };

export const KIND_HELP: Record<Kind, string> = {
  inspection: 'A planned site inspection with a checklist. Someone other than the conductor reviews it before it closes.',
  audit: 'A planned audit against a checklist or a standard. An approver who is not the auditor closes it.',
  quick: 'A short check done on the spot (a housekeeping round, a pre-start check). Completing it closes it. A worker who finds something sends it to a reviewer, who raises the actions and closes it.',
};

/** A record without a kind (made before this system) is an inspection. */
export const DEFAULT_KIND: Kind = 'inspection';
export const kindOf = (doc: { kind?: unknown } | null | undefined): Kind =>
  (KINDS as readonly string[]).includes(String(doc?.kind)) ? (doc?.kind as Kind) : DEFAULT_KIND;

/** Kinds that someone other than the conductor must review before they close. */
export const REVIEWED_KINDS: readonly Kind[] = ['inspection', 'audit'];

/** Who may conduct each kind: create it, start it, save its answers and submit it. */
export const CONDUCTORS: Record<Kind, readonly Role[]> = { inspection: REVIEWERS, audit: REVIEWERS, quick: STAFF };

/**
 * Who may close (or send back) a submitted record. A quick check is submitted only when its conductor cannot raise the
 * actions its findings need (a worker); every other quick check closes when it is completed.
 */
export const CLOSERS: Record<Kind, readonly Role[]> = { inspection: REVIEWERS, audit: APPROVERS, quick: REVIEWERS };

// ─── Stages ───────────────────────────────────────────────────────────────

export const STAGES = ['scheduled', 'in_progress', 'submitted', 'closed', 'cancelled'] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  scheduled: 'Scheduled', in_progress: 'In progress', submitted: 'Submitted', closed: 'Closed', cancelled: 'Cancelled',
};

export const STAGE_HELP: Record<Stage, string> = {
  scheduled: 'Planned for a date, with a conductor and a checklist. Nothing has been answered yet.',
  in_progress: 'The conductor is answering the checklist and recording findings. Saving keeps it here.',
  submitted: "Finished by the conductor and waiting for a reviewer. The findings of an inspection or audit are actions already; those of a worker's quick check become actions when the reviewer closes it.",
  closed: 'Closed, after review where one is needed (most quick checks close when completed). The answers and findings can no longer change.',
  cancelled: 'Cancelled with a written reason. It stays in the register and is not counted.',
};

export const TERMINAL_STAGES: readonly Stage[] = ['closed', 'cancelled'];
export const OPEN_STAGES: readonly Stage[] = ['scheduled', 'in_progress', 'submitted'];
/** Still for the conductor to do: the only stages in which an inspection can be overdue. */
export const TO_DO_STAGES: readonly Stage[] = ['scheduled', 'in_progress'];
/** Answers and findings can change only in these stages, and only by the conductor. */
export const ANSWERABLE_STAGES: readonly Stage[] = ['in_progress'];
/** A cancelled record stays in the register but is left out of every count. */
export const NOT_COUNTED_STAGES: readonly Stage[] = ['cancelled'];
export const countsInStatistics = (r: { status?: unknown } | null | undefined): boolean =>
  !(NOT_COUNTED_STAGES as readonly string[]).includes(String(r?.status ?? ''));

/** The stages a new record may be created in. A quick check is started the moment it is made. */
export const CREATE_STAGES: Record<Kind, readonly Stage[]> = {
  inspection: ['scheduled', 'in_progress'], audit: ['scheduled', 'in_progress'], quick: ['in_progress'],
};

// ─── Steps ────────────────────────────────────────────────────────────────

export type StepId = 'start' | 'reassign' | 'submit' | 'complete' | 'hand_over' | 'send_back' | 'close' | 'review_close' | 'cancel' | 'reopen' | 'add_note';

/**
 * any        anyone whose role is allowed
 * conductor  the assigned conductor
 * reviewer   anyone whose role is allowed EXCEPT the conductor (segregation: you cannot review your own inspection)
 * Administrators (OVERRIDERS) can do a conductor / reviewer step they are not entitled to, but only with a written
 * justification, which is recorded and flagged in the history.
 */
export type ActorRule = 'any' | 'conductor' | 'reviewer';
export type Tone = 'primary' | 'neutral' | 'warning' | 'danger';
/** The signed record a step stamps (who, and the server's time). */
export type RecordName = 'submission' | 'closure';

export type GateId = 'template' | 'conductor' | 'answered' | 'findings' | 'findings_complete' | 'raise_actions' | 'needs_review';

export interface StepDef {
  id: StepId;
  label: string;
  from: readonly Stage[];
  /** The stage it moves to, or 'SAME' for a step that leaves the stage as it is. */
  to: Stage | 'SAME';
  /** Every role that may do it for any kind; `rolesByKind` narrows it for a kind. */
  roles: readonly Role[];
  rolesByKind?: Partial<Record<Kind, readonly Role[]>>;
  actor: ActorRule;
  /** A written note (the history note) is mandatory. */
  reason: boolean;
  /** Shortest acceptable note; defaults to MIN_REASON_CHARS. */
  minNote?: number;
  tone: Tone;
  /** Top-level fields this step may change besides the standard ones (status, history, times). */
  writes: readonly string[];
  /** Fields that must actually change in this step. */
  requiredWrites?: readonly string[];
  record?: RecordName;
  onlyKinds?: readonly Kind[];
  exceptKinds?: readonly Kind[];
  /** The step turns the findings that have no action yet into actions, in the same transaction. */
  createsActions?: boolean;
}

/** What submitting or completing writes besides its record: the score, and the findings (to link each to its action). */
const SUBMIT_FIELDS = ['score', 'findings'] as const;

export const STEPS: Record<StepId, StepDef> = {
  start: {
    id: 'start', label: 'Start', from: ['scheduled'], to: 'in_progress',
    roles: STAFF, rolesByKind: CONDUCTORS, actor: 'conductor', reason: false, tone: 'primary', writes: [],
    exceptKinds: ['quick'],
  },
  reassign: {
    id: 'reassign', label: 'Change conductor', from: ['scheduled', 'in_progress'], to: 'SAME',
    roles: REVIEWERS, actor: 'any', reason: true, tone: 'warning', writes: ['conductor_id'], requiredWrites: ['conductor_id'],
    exceptKinds: ['quick'],
  },
  submit: {
    id: 'submit', label: 'Submit for review', from: ['in_progress'], to: 'submitted',
    roles: STAFF, rolesByKind: CONDUCTORS, actor: 'conductor', reason: false, tone: 'primary',
    writes: [...SUBMIT_FIELDS, 'submission'], requiredWrites: ['submission'], record: 'submission', createsActions: true,
    onlyKinds: ['inspection', 'audit'],
  },
  complete: {
    id: 'complete', label: 'Complete', from: ['in_progress'], to: 'closed',
    roles: STAFF, rolesByKind: CONDUCTORS, actor: 'conductor', reason: false, tone: 'primary',
    writes: [...SUBMIT_FIELDS, 'closure'], requiredWrites: ['closure'], record: 'closure', createsActions: true,
    onlyKinds: ['quick'],
  },
  // A worker cannot raise actions, so a worker's quick check with findings goes to a reviewer instead of being completed.
  hand_over: {
    id: 'hand_over', label: 'Send to a reviewer', from: ['in_progress'], to: 'submitted',
    roles: STAFF, rolesByKind: CONDUCTORS, actor: 'conductor', reason: false, tone: 'primary',
    writes: ['score', 'submission'], requiredWrites: ['submission'], record: 'submission',
    onlyKinds: ['quick'],
  },
  send_back: {
    id: 'send_back', label: 'Send back to the conductor', from: ['submitted'], to: 'in_progress',
    roles: REVIEWERS, rolesByKind: CLOSERS, actor: 'reviewer', reason: true, tone: 'warning', writes: [],
  },
  close: {
    id: 'close', label: 'Close', from: ['submitted'], to: 'closed',
    roles: REVIEWERS, rolesByKind: CLOSERS, actor: 'reviewer', reason: false, tone: 'primary',
    writes: ['closure'], requiredWrites: ['closure'], record: 'closure',
    onlyKinds: ['inspection', 'audit'],
  },
  review_close: {
    id: 'review_close', label: 'Raise actions and close', from: ['submitted'], to: 'closed',
    roles: REVIEWERS, rolesByKind: CLOSERS, actor: 'reviewer', reason: false, tone: 'primary',
    writes: ['findings', 'closure'], requiredWrites: ['closure'], record: 'closure', createsActions: true,
    onlyKinds: ['quick'],
  },
  cancel: {
    id: 'cancel', label: 'Cancel', from: ['scheduled', 'in_progress', 'submitted'], to: 'cancelled',
    roles: REVIEWERS, actor: 'any', reason: true, tone: 'danger', writes: [],
  },
  reopen: {
    id: 'reopen', label: 'Reopen', from: ['closed'], to: 'in_progress',
    roles: APPROVERS, actor: 'any', reason: true, tone: 'warning', writes: [],
    exceptKinds: ['quick'],
  },
  add_note: {
    id: 'add_note', label: 'Add a note', from: ['scheduled', 'in_progress', 'submitted', 'closed'], to: 'SAME',
    roles: STAFF, actor: 'any', reason: true, tone: 'neutral', writes: [],
  },
};

export const targetStage = (def: StepDef, from: Stage): Stage => (def.to === 'SAME' ? from : def.to);

/** Is this step available for this kind at all? */
export const stepAppliesToKind = (def: StepDef, kind: Kind): boolean =>
  (!def.onlyKinds || def.onlyKinds.includes(kind)) && !(def.exceptKinds && def.exceptKinds.includes(kind));

/** The roles that may do this step for this kind. */
export const rolesFor = (def: StepDef, kind: Kind): readonly Role[] => def.rolesByKind?.[kind] ?? def.roles;

// ─── Gates: what must be true before a step ───────────────────────────────

export const GATES: Record<GateId, string> = {
  template: 'The checklist has at least one item',
  conductor: 'A conductor is assigned',
  answered: 'Every item is answered',
  findings: 'Every failed or partial item has a finding',
  findings_complete: 'Every finding has a description, a risk, an owner and a due date',
  raise_actions: 'Whoever takes this step can raise the actions its findings need',
  needs_review: 'It has findings that the person sending it cannot turn into actions',
};

/** The gates of each step. Every gate is a hard requirement: nobody can pass one by writing a justification. */
export const STEP_GATES: Partial<Record<StepId, readonly GateId[]>> = {
  start: ['template', 'conductor'],
  submit: ['answered', 'findings', 'findings_complete', 'raise_actions'],
  complete: ['answered', 'findings', 'findings_complete', 'raise_actions'],
  hand_over: ['answered', 'findings', 'findings_complete', 'needs_review'],
  review_close: ['findings_complete', 'raise_actions'],
};

// ─── Answers, findings and the score ──────────────────────────────────────

export const ANSWERS = ['pass', 'fail', 'partial', 'na'] as const;
export type AnswerValue = (typeof ANSWERS)[number];
export const ANSWER_LABEL: Record<AnswerValue, string> = { pass: 'Pass', fail: 'Fail', partial: 'Partial', na: 'Not applicable' };

/** What an answer is worth in the score. Not applicable is left out of the score altogether. */
export const SCORE_WEIGHT: Record<'pass' | 'partial' | 'fail', number> = { pass: 1, partial: 0.5, fail: 0 };
export const SCORE_DECIMALS = 1;

/** Answers that need a finding, and so a corrective action with an owner and a due date. */
export const FINDING_ANSWERS: readonly AnswerValue[] = ['fail', 'partial'];

export const RISKS = ['Low', 'Medium', 'High', 'Critical'] as const;
export type Risk = (typeof RISKS)[number];
export const MIN_FINDING_CHARS = 5;

export const MAX = { title: 200, note: 1000, text: 2000, id: 128, items: 200, findings: 100, evidence: 20, url: 2000 } as const;

// ─── Numbers ──────────────────────────────────────────────────────────────

/** INS-2026-0001, AUD-2026-0001, CHK-2026-0001: one counter per kind, organisation and year. */
export const NUMBER_PREFIX: Record<Kind, string> = { inspection: 'INS', audit: 'AUD', quick: 'CHK' };
export const COUNTER_KIND: Record<Kind, 'ins' | 'aud' | 'chk'> = { inspection: 'ins', audit: 'aud', quick: 'chk' };

export const counterDocId = (kind: Kind, orgId: string, year: number): string => `${COUNTER_KIND[kind]}_${orgId}_${year}`;
export const formatNumber = (kind: Kind, year: number, n: number): string =>
  `${NUMBER_PREFIX[kind]}-${year}-${String(n).padStart(4, '0')}`;
export function parseNumber(s: string): { kind: Kind; year: number; n: number } | null {
  const m = /^(INS|AUD|CHK)-(\d{4})-(\d{4,})$/.exec(String(s || '').trim().toUpperCase());
  if (!m) return null;
  const kind = KINDS.find(k => NUMBER_PREFIX[k] === m[1]) as Kind;
  return { kind, year: Number(m[2]), n: Number(m[3]) };
}

// ─── What a new record contains, and what saving may change ───────────────

/** The fields the person making a record chooses. Everything else is set by the system. */
export const CONTENT_KEYS = ['kind', 'title', 'project_id', 'location', 'template', 'items', 'due_date', 'conductor_id', 'scope'] as const;

/** Every top-level field of a new record (the rules will refuse anything else). */
export const CREATE_KEYS = [
  ...CONTENT_KEYS, 'org_id', 'number', 'inspection_year', 'status', 'creator_id', 'answers', 'findings', 'history',
  'stage_times', 'last_transition_at', 'created_at', 'updated_at',
] as const;

/**
 * The fields the conductor changes while the record is in progress, by a plain write (no transaction, no number),
 * so that recording answers works with no signal. Submitting, reviewing and closing need a connection.
 */
export const SAVE_FIELDS = ['answers', 'findings'] as const;

// ─── Findings become actions ──────────────────────────────────────────────

/** The priority of the action made from a finding, by its risk. */
export const ACTION_PRIORITY: Record<Risk, 'low' | 'medium' | 'high' | 'critical'> = {
  Low: 'low', Medium: 'medium', High: 'high', Critical: 'critical',
};
/** The `source.type` of the actions of each kind (the Actions module has no "quick check": it is an inspection to it). */
export const ACTION_SOURCE: Record<Kind, 'inspection' | 'audit'> = { inspection: 'inspection', audit: 'audit', quick: 'inspection' };
export const ACTION_KIND = 'corrective';
/** Who may raise actions: the Actions module lets only these roles create one (a test compares the two lists). */
export const ACTION_RAISERS: readonly Role[] = REVIEWERS;
/** Longest title an action takes. */
export const ACTION_TITLE_MAX = 200;

// ─── Who is told ──────────────────────────────────────────────────────────

export type NotifyStep = StepId | 'create';
export type Audience = 'conductor' | 'previous_conductor' | 'creator' | 'hse_managers' | 'reviewers';
export const AUDIENCE_LABEL: Record<Audience, string> = {
  conductor: 'the conductor', previous_conductor: 'the previous conductor', creator: 'whoever made it', hse_managers: 'the HSE managers of the project', reviewers: 'the reviewers of the project (the administrators when there is no other)',
};
/** Who hears about each step. The person who took the step is never told about their own step. */
export const NOTIFY: Record<NotifyStep, readonly Audience[]> = {
  create: ['conductor'],
  start: ['creator'],
  reassign: ['conductor', 'previous_conductor'],
  submit: ['hse_managers'],
  complete: ['creator'],
  hand_over: ['reviewers'],
  send_back: ['conductor'],
  close: ['conductor', 'creator'],
  review_close: ['conductor', 'creator'],
  cancel: ['conductor', 'creator'],
  reopen: ['conductor', 'creator'],
  add_note: ['conductor', 'creator'],
};

/** "a" or "an" before a word: an inspection, an audit, a quick check. */
export const article = (word: string): string => (/^[aeiou]/i.test(word) ? 'an' : 'a');
/** The same at the start of a sentence: An inspection, A quick check. */
export const articleCap = (word: string): string => (article(word) === 'an' ? 'An' : 'A');

// ─── What the database rules need ─────────────────────────────────────────

/** The yearly counters of the three kinds, in the shape the shared COMMON rules take (kind, prefix, who may touch it). */
export const COUNTERS = [
  { kind: 'ins', prefix: 'INS', roles: CONDUCTORS.inspection },
  { kind: 'aud', prefix: 'AUD', roles: CONDUCTORS.audit },
  { kind: 'chk', prefix: 'CHK', roles: CONDUCTORS.quick },
] as const;

/** The keys of one history entry (see LogEntry in engine.ts). */
export const HISTORY_KEYS = ['action', 'from', 'stage', 'user_id', 'user_name', 'role', 'timestamp', 'note', 'override', 'justification', 'changes'] as const;
/** What every step may change besides its own fields. */
export const COMMON_TRANSITION_KEYS = ['status', 'history', 'stage_times', 'last_transition_at', 'updated_at'] as const;
/** The fields every new record has (due_date is also needed for an inspection or an audit). */
export const CREATE_REQUIRED = [
  'kind', 'title', 'project_id', 'items', 'conductor_id', 'org_id', 'number', 'inspection_year', 'status', 'creator_id',
  'answers', 'findings', 'history', 'stage_times', 'last_transition_at', 'created_at', 'updated_at',
] as const;
/** What a score holds. */
export const SCORE_KEYS = ['items', 'unanswered', 'passed', 'partial', 'failed', 'na', 'scored', 'earned', 'percent'] as const;
/** The keys of a signed record (by, server time, and the note when there is one). */
export const RECORD_KEYS = ['by', 'at', 'note'] as const;
/** Fields a step writes that need their own check. */
export const FIELD_SPECS = { conductor_id: { kind: 'id' } } as const;
export const OPTIONAL_TEXT = ['scope'] as const;
export const OPTIONAL_MAPS = ['location', 'template'] as const;
/** A day, as written YYYY-MM-DD (the rules check the shape; the engine checks it is a real day). */
export const ISO_DATE_PATTERN = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
/** Numbered records are never deleted: they are cancelled, with a reason. An old record (no number) may be deleted by these. */
export const LEGACY_DELETE_ROLES: readonly Role[] = OVERRIDERS;
