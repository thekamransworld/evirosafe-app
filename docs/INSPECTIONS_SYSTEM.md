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
| Quick check (`quick`) | A short check done on the spot (a housekeeping round, a pre-start check). Completing it closes it. A worker who finds something sends it to a reviewer, who raises the actions and closes it. | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the conductor, by completing it (a check a worker has findings on: a reviewer) | `CHK-YYYY-NNNN` | In progress |

## Stages

| Stage | Meaning |
|---|---|
| Scheduled (`scheduled`) | Planned for a date, with a conductor and a checklist. Nothing has been answered yet. |
| In progress (`in_progress`) | The conductor is answering the checklist and recording findings. Saving keeps it here. |
| Submitted (`submitted`) | Finished by the conductor and waiting for a reviewer. The findings of an inspection or audit are actions already; those of a worker's quick check become actions when the reviewer closes it. |
| Closed (`closed`) | Closed, after review where one is needed (most quick checks close when completed). The answers and findings can no longer change. |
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
| Send to a reviewer | In progress | → Submitted | quick | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the assigned conductor | no | a signed `submission` record |
| Send back to the conductor | Submitted | → In progress | every kind | inspection: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead; audit: admin, org admin, hse manager; quick: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | anyone with an allowed role EXCEPT the conductor | required, at least 5 characters | — |
| Close | Submitted | → Closed | inspection, audit | inspection: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead; audit: admin, org admin, hse manager | anyone with an allowed role EXCEPT the conductor | no | a signed `closure` record |
| Raise actions and close | Submitted | → Closed | quick | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | anyone with an allowed role EXCEPT the conductor | no | a signed `closure` record; turns the findings into actions |
| Cancel | Scheduled, In progress, Submitted | → Cancelled | every kind | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | anyone with an allowed role | required, at least 5 characters | — |
| Reopen | Closed | → In progress | inspection, audit | admin, org admin, hse manager | anyone with an allowed role | required, at least 5 characters | — |
| Add a note | Scheduled, In progress, Submitted, Closed | stays | every kind | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | anyone with an allowed role | required, at least 5 characters | — |

Administrators (admin, org admin) can do a conductor or reviewer step they are not entitled to, but only with a written justification of at least 10 characters, which is recorded and flagged in the history.

## Before a step: the gates

Every gate is a hard requirement. Nobody can pass one by writing a justification.

| Step | Must be true |
|---|---|
| Start | The checklist has at least one item; A conductor is assigned |
| Submit for review | Every item is answered; Every failed or partial item has a finding; Every finding has a description, a risk, an owner and a due date; Whoever takes this step can raise the actions its findings need |
| Complete | Every item is answered; Every failed or partial item has a finding; Every finding has a description, a risk, an owner and a due date; Whoever takes this step can raise the actions its findings need |
| Send to a reviewer | Every item is answered; Every failed or partial item has a finding; Every finding has a description, a risk, an owner and a due date; It has findings that the person sending it cannot turn into actions |
| Raise actions and close | Every finding has a description, a risk, an owner and a due date; Whoever takes this step can raise the actions its findings need |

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
A tap is written at once and typed text after a short pause. A step waits until the server has this device's writes. The screen says "saved on this device" only when the browser can keep unsent writes through a reload. Photos need a connection.
The opening and closing meeting records of the old screen are not carried over (decided 13 December 2026); the old records keep them.
Each answer is written on its own path (`answers.<item>`), so two devices recording different answers do not overwrite each other.
Submitting, reviewing and closing need a connection, because each reads the server copy first.
A finding that already has an action is locked in the record: it cannot be changed or removed there. Change the action instead.

## Findings become actions

When a record is submitted or a quick check is completed (a worker’s quick check: when the reviewer closes it) every finding that has no action yet becomes one:

- type `corrective`; priority from the risk (Low → low, Medium → medium, High → high, Critical → critical); owner and due date as the conductor wrote them;
- source: the record, with its number and the finding's id (`source.type` is `inspection` or `audit`: a quick check counts as an inspection to the Actions module);
- title: the record number and the first line of the finding; description: the checklist item, the finding and where it came from;
- each action is its OWN commit: it takes its number from the actions counter in the same transaction (the database accepts a counter that moves by exactly one in a commit, so three actions cannot share one), and the finding then holds the id and number of its action;
- before making an action the service looks for one that already exists for that finding of that record, so a submission that stopped half way is finished by trying again and never makes an action twice.

If any finding cannot become a valid action, the step is refused before anything is written. If the connection drops after some actions were made, the record stays where it was, the person is told how many actions already exist, and trying again finishes it.

## Who is told

| Step | Told |
|---|---|
| Create | the conductor |
| Start | whoever made it |
| Change conductor | the conductor; the previous conductor |
| Submit for review | the HSE managers of the project |
| Complete | whoever made it |
| Send to a reviewer | the reviewers of the project (the administrators when there is no other) |
| Send back to the conductor | the conductor |
| Close | the conductor; whoever made it |
| Raise actions and close | the conductor; whoever made it |
| Cancel | the conductor; whoever made it |
| Reopen | the conductor; whoever made it |
| Add a note | the conductor; whoever made it |

The person who took the step is never told about it. At most 25 people are told for one step. A person who is not active, or who is in another organisation, is never told.

## Numbers and overdue

Numbers are `INS-YYYY-NNNN`, `AUD-YYYY-NNNN`, `CHK-YYYY-NNNN`: one yearly counter per kind and organisation (counter documents `ins_<org>_2026`, `aud_<org>_2026`, `chk_<org>_2026`).
A record is overdue when it is still scheduled or in progress and its due date is before today. Overdue is worked out when it is shown; it is never stored as a status.

## What the database enforces, and what it does not

The rules for the `inspections` collection are generated from this model (`scripts/inspections-rules-lib.mjs`) and tested against the engine for every stage, kind, step, role and relation (`tests/inspections.rules.sim.test.ts`). They are NOT in `firestore.rules` yet: they go in at go-live, together with the new screens.

**Enforced:** who may create each kind and who may do each step (role, kind, and that you cannot review or close your own work); the signed submission and closure records, stamped with server time; an append-only history that names the person really making the request; server-stamped times; numbers tied to the yearly counter value (one cannot be invented or used twice); answers and findings saved only by the conductor while the record is in progress; a submitted checklist has as many answers as items and a score whose parts add up; the number of findings cannot change in a submission; no deletion of a numbered record; and the gates `template`, `conductor`, `answered`, `raise_actions`, `needs_review`.

**Not enforced** (a rule cannot loop over a checklist; the engine and the service check these): the gates `findings` and `findings_complete`; that the answers belong to real items; the contents of findings and checklist items beyond their number; that a finding's action link points to a real action; the rounding of the percentage; that a new conductor is a real person with a suitable role.

**Proven by the in-repo interpreter, not yet live:** the rules, the engine and the service are tested against each other (every write of the service is judged by the generated rules), but the Firebase emulator has not been run and nothing here has been tried against the real database. At go-live, submit an inspection with three findings (three actions, one commit each, then the submission), and once cut the connection half way through a submission and try again.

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
14. Only someone who may raise actions (admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead) can finish a record that has findings. A worker completes a quick check that has none; one with findings goes to a reviewer (the project’s reviewers are told, or the administrators when there is no other), who raises the actions and closes it, or sends it back.

## Moving the old records

Old inspections, audits and checklist runs are COPIED into numbered records by `scripts/upgrade-inspections.mjs` (a dry run first; `--apply` writes, after you type MOVE). The old records are never changed: they stay, read-only once the new rules are live, until somebody has checked the copies. A copy keeps the old id (`legacy_id`), the old status (`legacy_status`) and the dates it had, and takes the next number of its kind for this year, oldest first. Running it again skips what is already copied. Defaults to confirm:

1. An old inspection becomes:

| Old status | Becomes |
| --- | --- |
| Draft, Scheduled, Overdue | `scheduled` (overdue is now computed from the due date) |
| Ongoing, In Progress | `in_progress` |
| Submitted, Under Review, Pending Review | `submitted` (waits for a reviewer) |
| Completed, Approved, Closed, Archived | `closed` (a reviewer can reopen it) |

2. An old audit keeps its random number as `legacy_number` and gets a real one. In progress stays in progress, completed becomes closed, cancelled stays cancelled. Audits never had a project and the copy has none, so the whole organisation sees it.
3. An old checklist run becomes a quick check (completed becomes closed). A run in which nothing was answered, or everything is not applicable, is marked not scored; the 100% the old screen stored is kept as `legacy.stored_score` and means nothing.
4. The text of the checklist items comes from the organisation templates in the database. Where the template cannot be found (the 50 templates in `src/data.ts` are not in the database), the items are listed by number only, and the dry run says so for each record.
5. Findings are carried over with their risk, owner, due date and the https photo links that are real. The random stock photos the old screen stored are dropped. Findings have no corrective action, because the old system never made them. Where no owner or risk was recorded, the conductor and Medium are used, and the dry run says so.
6. Where nobody responsible can be identified, the administrator who runs the move is listed as the conductor, and as the person who closed a closed copy (who really closed it is in the old record).

## Go-live order

1. Deploy `firestore.rules`: the three counters (`ins`, `aud`, `chk`) are already in its common section. No client change. (To try the screens before go-live, use a test project: docs/DEV_TEST.md.)
2. Run the move: the dry run, read its report, then `--apply`. Skip steps 2 and 3 when the old records are test data: they then stay where they are, untouched, and the numbers start at 0001. (On 16 December 2026 the dry run on org_1 found 1 inspection, 2 audits and 7 checklist runs, judged to be test data.)
3. Check the copies: the counts, a few records, the list.
4. Switch on. Set `GO_LIVE` to true in `src/lib/inspections/model.ts`: it is the one switch. It turns on the new screens (`src/lib/inspections/flag.ts`) and makes `npm run gen:rules` swap the interim lock on `inspections` for the generated rules. Run `npm run gen:rules`, `npm run test:all` and `npm run check:rules`, push (Vercel deploys the screens), then `firebase deploy --only firestore:rules` straight after. While `GO_LIVE` is false the app shows the old Inspections screen and nothing of the new system runs.

The move comes before step 4 because the new rules only let a record start empty. To roll back, set `GO_LIVE` back to false, restore the previous `firestore.rules` with `git checkout` and deploy (the generator refuses a false switch while the generated section is still in the file). Live checks: create; start; save an answer with the connection off, then on; submit with three findings; cut the connection half way through a submission once and try again; close by someone else; a worker quick check with nothing to report (closes) and with a finding (goes to a reviewer, who closes it and gets one action per finding); a client viewer cannot write.

## The screens that read inspection records

The KPI, the statistics, the data export, the certified profile and the project timeline read the collection through `src/lib/inspections/compat.ts`, which understands both shapes. An old record that the upgrade has copied is left out (the copy counts, or it would count twice). Only inspections count in the KPI and the statistics: audits and quick checks live in the same collection now but never were part of those figures. An old record counts as done exactly as before (the KPI: Closed; the statistics: Approved or Closed); a numbered one when it is closed, and a cancelled numbered one is not counted as a missed inspection. The export lists every record with its number, kind, stage and score. The profile counts a numbered record once its conductor has handed it in. The old creation button on the Housekeeping screen is replaced by a hint once the new system is on, because the new rules refuse the old shape. The KPI card says "in this period" but, as before, counts all time: that was left as it was.

Old screens once the system is on: "Audit & Inspection" is no longer offered in the menu and a stale link to it opens Inspections; the Start button of Checklists goes (the screen stays for the templates, until the template library exists). Old audits and checklist runs that were not moved stay in their collections and are no longer shown.

## Not built yet

The decision layer, the write plans, the rules generator, the service (`src/services/inspectionsService.ts`), the controller (`src/hooks/useInspectionsController.ts`), the move of old records (`scripts/upgrade-inspections.mjs`) and the screens (`src/components/inspections`: the list with its tabs and filters, creating a record, a record with its next steps, each blocked step giving its reason, and conducting it: answers, findings, photos and autosave) exist and are tested. None of the screens has been tried in a browser by the tests. The screens are dark behind the switch above. Still to build:

- the generated inspections rules in `firestore.rules`, which go in when `GO_LIVE` is set (go-live, in the order above). Until then `inspections`, `audits`, `checklist_templates` and `checklist_runs` keep the interim role lock;
- the template library with versions.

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
