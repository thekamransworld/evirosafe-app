# Inspections, audits and quick checks

> Generated from `src/lib/inspections/model.ts`. Do not edit by hand.
> Regenerate with `npm run gen:docs`; `npm run check:docs` fails if this file is out of date.

> **This describes the decision layer and the write plans** (`model.ts`, `engine.ts`, `writes.ts`, `notify.ts`): tested, but not used by the app yet. See "Not built yet".

## What it is

One record for every inspection, audit and quick check, from the plan to its closure. Each has a number
(`INS-YYYY-NNNN`, `AUD-YYYY-NNNN`, `CHK-YYYY-NNNN`), moves through the stages below only by the steps below,
and carries a copy of the checklist it was made from, so a later change to a template never changes a finished record.
It replaces three things that exist today and do not talk to each other: the Inspections screen (collection `inspections`),
the Audit & Inspection screen (collection `audits`, whose checklists are written inside the screen) and the Checklists and
Housekeeping screens (`checklist_templates`, `checklist_runs`).

## Kinds

| Kind | What it is | Conducted by | Closed by | Number | Created in |
|---|---|---|---|---|---|
| Inspection (`inspection`) | A planned site inspection with a checklist. Someone other than the conductor reviews it before it closes. | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead, not the conductor | `INS-YYYY-NNNN` | Scheduled or In progress |
| Audit (`audit`) | A planned audit against a checklist or a standard. An approver who is not the auditor closes it. | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | admin, org admin, hse manager, not the conductor | `AUD-YYYY-NNNN` | Scheduled or In progress |
| Quick check (`quick`) | A short check done on the spot (a housekeeping round, a pre-start check). Completing it closes it; nobody reviews it. | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the conductor, by completing it | `CHK-YYYY-NNNN` | In progress |

## Stages

| Stage | Meaning |
|---|---|
| Scheduled (`scheduled`) | Planned for a date, with a conductor and a checklist. Nothing has been answered yet. |
| In progress (`in_progress`) | The conductor is answering the checklist and recording findings. Saving keeps it here. |
| Submitted (`submitted`) | Finished by the conductor and waiting for review. Its findings are now actions with an owner and a due date. |
| Closed (`closed`) | Reviewed and closed (a quick check closes when it is completed). The answers and findings can no longer change. |
| Cancelled (`cancelled`) | Cancelled with a written reason. It stays in the register and is not counted. |

Answers and findings can change only while a record is in progress, and only by the conductor.
A cancelled record stays in the register and in exports but is not counted (`cancelled`).

## Steps: who may do what

| Step | From | To | Kinds | Roles | Who | Written note | Records |
|---|---|---|---|---|---|---|---|
| Start | Scheduled | → In progress | inspection, audit | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | the assigned conductor | no | — |
| Change conductor | Scheduled, In progress | stays | inspection, audit | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | anyone with an allowed role | required, at least 5 characters | — |
| Submit for review | In progress | → Submitted | inspection, audit | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | the assigned conductor | no | a signed `submission` record; turns the findings into actions |
| Complete | In progress | → Closed | quick | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the assigned conductor | no | a signed `closure` record; turns the findings into actions |
| Send back to the conductor | Submitted | → In progress | inspection, audit | inspection: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead; audit: admin, org admin, hse manager | anyone with an allowed role EXCEPT the conductor | required, at least 5 characters | — |
| Close | Submitted | → Closed | inspection, audit | inspection: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead; audit: admin, org admin, hse manager | anyone with an allowed role EXCEPT the conductor | no | a signed `closure` record |
| Cancel | Scheduled, In progress, Submitted | → Cancelled | every kind | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | anyone with an allowed role | required, at least 5 characters | — |
| Reopen | Closed | → In progress | inspection, audit | admin, org admin, hse manager | anyone with an allowed role | required, at least 5 characters | — |
| Add a note | Scheduled, In progress, Submitted, Closed | stays | every kind | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | anyone with an allowed role | required, at least 5 characters | — |

Administrators (admin, org admin) can do a conductor or reviewer step they are not entitled to, but only with a written justification of at least 10 characters, which is recorded and flagged in the history.

## Before a step: the gates

Every gate is a hard requirement. Nobody can pass one by writing a justification.

| Step | Must be true |
|---|---|
| Start | The checklist has at least one item; A conductor is assigned |
| Submit for review | Every item is answered; Every failed or partial item has a finding; Every finding has a description, a risk, an owner and a due date |
| Complete | Every item is answered; Every failed or partial item has a finding; Every finding has a description, a risk, an owner and a due date |

## Answers, findings and the score

Each checklist item is answered `pass`, `fail`, `partial`, `na`. An item with no valid answer is unanswered, which is not the same as not applicable.
An item answered `fail` or `partial` needs a finding: a description of at least 5 characters, a risk (Low, Medium, High, Critical), a person responsible and a due date.
Evidence is optional. When given it must be an https link; the screens still to be built will offer only files that were really uploaded, never made-up links.

The score is the answers' worth added up and divided by the items that count: pass 1, partial 0.5, fail 0; not applicable is left out.
It is shown as a percentage to 1 decimal place. It is **not available** (empty, never 0 or 100) while any item is unanswered, or when every item is not applicable.
No pass or fail verdict is attached to a percentage: no threshold is built in.

## Saving while in progress

While a record is in progress its conductor, and nobody else (an administrator changes the conductor instead), records the `answers` and `findings`.
Saving is a plain write of those fields: it needs no number and no transaction, so it works with no signal and syncs later.
Each answer is written on its own path (`answers.<item>`), so two devices recording different answers do not overwrite each other.
Submitting, reviewing and closing need a connection, because each reads the server copy first.
A finding that already has an action is locked in the record: it cannot be changed or removed there. Change the action instead.

## Findings become actions

When a record is submitted (or a quick check is completed) every finding that has no action yet becomes one, in the same write:

- type `corrective`; priority from the risk (Low → low, Medium → medium, High → high, Critical → critical); owner and due date as the conductor wrote them;
- source: the record, with its number and the finding's id (`source.type` is `inspection` or `audit`: a quick check counts as an inspection to the Actions module);
- title: the record number and the first line of the finding; description: the checklist item, the finding and where it came from;
- each action takes its number from the actions counter in the same transaction, and the finding then holds the id and number of its action.

If any finding cannot become a valid action, the step is refused and nothing is written.

## Who is told

| Step | Told |
|---|---|
| Create | the conductor |
| Start | whoever made it |
| Change conductor | the conductor; the previous conductor |
| Submit for review | the HSE managers of the project |
| Complete | whoever made it |
| Send back to the conductor | the conductor |
| Close | the conductor; whoever made it |
| Cancel | the conductor; whoever made it |
| Reopen | the conductor; whoever made it |
| Add a note | the conductor; whoever made it |

The person who took the step is never told about it. At most 25 people are told for one step. A person who is not active, or who is in another organisation, is never told.

## Numbers and overdue

Numbers are `INS-YYYY-NNNN`, `AUD-YYYY-NNNN`, `CHK-YYYY-NNNN`: one yearly counter per kind and organisation (counter documents `ins_<org>_2026`, `aud_<org>_2026`, `chk_<org>_2026`).
A record is overdue when it is still scheduled or in progress and its due date is before today. Overdue is worked out when it is shown; it is never stored as a status.

## Defaults to confirm with the client's procedure

These are defaults. Each is one line in `model.ts`, and the tests show where it matters.

1. Quick checks are not reviewed: completing one closes it. Its findings still become actions. Whoever may be on site (admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead) can run one.
2. Inspections and audits are conducted by admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead, not by workers. An inspection is reviewed by admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead; an audit is closed only by admin, org admin, hse manager. In both the reviewer is never the conductor.
3. Closing does not wait for the corrective actions to be finished: the actions have their own steps and their own verification.
4. A failed or a partial answer both need a finding. Not applicable needs no reason.
5. Nothing can be submitted with an unanswered item.
6. A closed record can be reopened only by an approver, with a written reason, and never a quick check.
7. Reviewers can cancel a record at any open stage, with a written reason.
8. Any member of staff can add a note to a record that is not cancelled.
9. Quick checks have their own number (`CHK`) so that daily rounds do not use up the inspection numbers.
10. The score is not turned into pass or fail: the client decides the thresholds, if any.
11. A finding that already has an action is locked in the record: change the action instead.
12. Findings become corrective actions when the record is submitted, with the priority taken from the risk and the due date the conductor chose.
13. On submission the HSE managers of the project are told. Everyone else hears about a record only when it is assigned to them, sent back, closed, cancelled, reopened or annotated.

## Not built yet

The decision layer and the write plans exist and are tested (`model.ts`, `engine.ts`, `writes.ts`, `notify.ts`). Nothing in the app calls them yet. Still to build:

- the Firestore rules generated from `model.ts`, and the counters of the three kinds. Until then `inspections`, `audits`, `checklist_templates` and `checklist_runs` keep the interim role lock in `firestore.rules`;
- the service (the transactions that read the server copy, take the numbers, write the record and its actions) and the controller;
- the screens, the upload of evidence and the template library with versions;
- the move of old inspections, audits and checklist runs into the new records.

## What the old screens get wrong, which this replaces

Found by reading their code (the blank-run score was read, not run):

- the inspection creation form saves random stock-photo links as evidence instead of the files that were chosen;
- a checklist run in which nothing was answered scores 100%, because every item starts as not applicable and not applicable is left out;
- findings with a required corrective action never become actions;
- audit numbers are random (`AUD-YYYY-` and four random digits) and inspections have no number;
- "Overdue" is a status that nothing ever sets, so that tab is always empty;
- "completed" means three different things on three screens;
- converting a finding into an incident report makes any finding that is not an unsafe act or condition an "Incident", with no link back;
- checklist templates have no versions, and 50 templates written in `src/data.ts` stand in whenever the database has none;
- audits carry no project, so a restricted user sees every audit of the organisation.
