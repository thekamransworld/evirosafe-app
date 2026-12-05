# Incident reports

> Generated from `src/lib/incidents/model.ts` and the generated Firestore rules. Do not edit by hand.
> Regenerate with `npm run gen:docs`; `npm run check:docs` fails if this file is out of date.

## What it is

One record for every incident, near miss, unsafe act or condition and observation reported on site, from the report to its closure.
Each has a number (`INC-YYYY-NNNN`), moves through the stages below only by the steps below, and keeps a history nobody can rewrite.
It lives in the `reports` collection, so everything that already reads reports (dashboards, KPIs, exports, root-cause analysis, an inspection finding converted into a report) keeps working.
It replaces the old status dropdown, which let anyone set any status, and the `capa[]` list inside a report as the place to work on actions: actions are in the unified Actions now.

## Stages

| Stage | Meaning |
|---|---|
| Draft (`draft`) | Not yet submitted. Only the person who started it can submit or withdraw it. |
| Submitted (`submitted`) | Reported. An HSE reviewer, who is not the reporter, takes it for review. |
| Under review (`under_review`) | An HSE reviewer is triaging it: classification, actual and potential severity, and who investigates. |
| Investigation (`investigation`) | The assigned investigator finds the cause. Above the severity threshold a root-cause analysis (RCA) is required. |
| Awaiting closure (`pending_closure`) | Investigation done. An approver closes it once every linked action is verified. |
| Closed (`closed`) | Closed. An approver can reopen it with a written reason. |
| Cancelled (`cancelled`) | Cancelled with a reason. A submitted report is never deleted. |

Drafts and cancelled reports stay in the register and in exports, but are not counted in KPIs, trends or dashboards.

## Steps: who may do what

| Step | From | To | Roles allowed | Who exactly | Written note | Applies to | Also changes |
|---|---|---|---|---|---|---|---|
| Submit report | Draft | Submitted | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the person who reported it | no | every type |  |
| Take for review | Submitted | Under review | admin, org admin, hse manager, hse officer | anyone with an allowed role EXCEPT the reporter | no | not Leadership Event, Positive Observation |  |
| Classify and assign investigator | Under review | Investigation | admin, org admin, hse manager, hse officer | anyone with an allowed role EXCEPT the reporter | no | not Leadership Event, Positive Observation | `triage`, `classification`, `investigator_id` |
| Change investigator | Investigation | (stays) | admin, org admin, hse manager, hse officer | anyone with an allowed role | required (at least 5 characters) | every type | `investigator_id` |
| Complete investigation | Investigation | Awaiting closure | admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead | the assigned investigator, or an approver | required (at least 20 characters) | every type | `investigation`, `root_cause` |
| Send back to investigation | Awaiting closure | Investigation | admin, org admin, hse manager | anyone with an allowed role | required (at least 5 characters) | every type |  |
| Close incident | Awaiting closure | Closed | admin, org admin, hse manager | an approver who is NOT the reporter and did NOT record the investigation | required (at least 5 characters) | every type | `closure` |
| File for the record | Submitted | Closed | admin, org admin, hse manager, hse officer | anyone with an allowed role EXCEPT the reporter | required (at least 5 characters) | only Leadership Event, Positive Observation | `closure` |
| Reopen | Closed | Investigation | admin, org admin, hse manager | anyone with an allowed role | required (at least 5 characters) | every type |  |
| Withdraw (reported in error) | Draft, Submitted | Cancelled | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | the person who reported it | required (at least 5 characters) | every type |  |
| Cancel | Submitted, Under review, Investigation, Awaiting closure | Cancelled | admin, org admin, hse manager | anyone with an allowed role | required (at least 5 characters) | every type |  |
| Acknowledge receipt | Submitted, Under review, Investigation, Awaiting closure, Closed | (stays) | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | anyone with an allowed role | no | every type | `acknowledgements` |
| Add note | Draft, Submitted, Under review, Investigation, Awaiting closure, Closed | (stays) | admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead | anyone with an allowed role | required (at least 5 characters) | every type |  |

- **Segregation of duties.** Nobody takes their own report for review, triages it, or files it for the record, and nobody closes a report they reported. The person who recorded the investigation cannot close it either. Only the administrator override below can set this aside.
- **Administrator override.** The administrator roles (admin, org admin) can do a step whose "who exactly" rule they do not meet, but only with a written justification of at least 10 characters. It is recorded in the history and flagged.
- **Closing needs every linked action verified and closed.** An approver can pass this in writing (the same justification, also flagged). The database cannot check it, because a rule cannot look at other documents: the screen does.
- **A root-cause analysis (RCA) can be required.** When the triage says so, an investigation cannot be completed until it names the RCA it relied on. Nobody can pass this one. The database checks that an RCA is named, not that it exists.
- **Written notes** are at least 5 characters where a step needs one, and the investigation summary at least 20.
- **Signed records.** Triage, completing the investigation and closing each stamp a record (who, the database's own time, what was decided). The person and the time cannot be set by the browser.
- **History** is append-only: the database refuses any write that changes or removes an earlier entry. Every entry names the person actually making the request, the stage before and after, and any override with its justification.
- **Times** (the stage times and the last change) are the database's own, never the device's.

## Observations

Leadership Event and Positive Observation are not incidents. They skip triage and investigation: an HSE person who did not report it files it for the record, with a note. An approver can still reopen a filed observation; it then goes to the investigation stage like any other report.

## Who may report, change and delete

- Report: admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead. A read-only client viewer cannot.
- A filed report's content is not edited afterwards: the database accepts only the steps above. A correction goes in as a note.
- **Injury details are private.** Who was injured and how (`person_name`, `designation`, `nature_of_injury`, `body_part_affected`, `treatment_given`, `injured_person`, `injury_type`, `body_part`) is taken out of the report and kept in a document of its own (`report_private`, same id as the report). It is made together with the report, in the same transaction, and never changed. Only admin, org admin, hse manager, hse officer, the reporter and the investigator of that report can read it: a read-only client viewer, a supervisor or a site lead who is not the investigator cannot. The database refuses a new report that still carries these fields.
- Delete: nobody, except the person who started a report that is still a draft. A submitted report is cancelled with a reason instead. An old report that has not been upgraded can be deleted by an administrator.

## Fields

| Field | Notes |
|---|---|
| `number`, `report_year` | `INC-YYYY-NNNN`, one counter per organisation per year, taken in the same transaction that creates the report, so a number is never skipped or reused |
| `type` | `Incident`, `Accident`, `Near Miss`, `Unsafe Act`, `Unsafe Condition`, `First Aid Case (FAC)`, `Medical Treatment Case (MTC)`, `Lost Time Injury (LTI)`, `Restricted Work Case (RWC)`, `Property / Asset Damage`, `Environmental Incident`, `Fire Event`, `Leadership Event`, `Positive Observation` |
| `status` | `draft`, `submitted`, `under_review`, `investigation`, `pending_closure`, `closed`, `cancelled` |
| `reporter_id`, `creator_id`, `investigator_id` | users-collection document ids |
| `project_id` | required; decides who can see it |
| `classification` | `To Be Determined`, `Minor`, `Moderate`, `Major`, `Fatal` |
| `root_cause` | `Human Error`, `Equipment Failure`, `Process Deficiency`, `Environment`, `Other` |
| `triage`, `investigation`, `closure` | signed records: `{by, at, ...}`. Triage: `classification`, `actual_severity`, `potential_severity`, `rca_required`. Investigation: `summary`, `rca_id`. Closure: `note` |
| `acknowledgements` | list of `{user_id, acknowledged_at}`, added one at a time by the person acknowledging |
| `history` | append-only list of what happened, by whom, with notes, overrides and changes |
| `report_private/{report id}` | the private injury document: `org_id`, `project_id`, `report_id`, `reporter_id`, `injury` |
| `stage_times`, `last_transition_at`, `updated_at` | database time |
| `upgraded` | only on reports made before the new system and upgraded in place |
| the report form's own fields | `type`, `project_id`, `occurred_at`, `location`, `description`, `evidence_urls`, `risk_pre_control`, `work_related`, `impacted_party`, `conditions`, `immediate_actions`, `further_corrective_action_required`, `details`, `distribution`, `identification`, `classification_codes`, `ai_evidence_summary`, `ai_suggested_evidence`, `witnesses`, `timeline`, `classification`, `costs`, `compliance`, `root_cause`, `lessons_learned`, `prevention_strategy`, `reported_at`: stored as filed; the database accepts these on a new report and no others |

## Who is told

Never the person who did the step. Only active people of the same organisation. A notification is private to its recipient.

| After | Told |
|---|---|
| Reported | the HSE managers of the project |
| Submit report | the HSE managers of the project |
| Take for review | the person who reported it |
| Classify and assign investigator | the person who reported it, the assigned investigator |
| Change investigator | the assigned investigator, the previous investigator (when it changed) |
| Complete investigation | the HSE managers of the project |
| Send back to investigation | the assigned investigator |
| Close incident | the person who reported it, the assigned investigator |
| File for the record | the person who reported it |
| Reopen | the person who reported it, the assigned investigator, the HSE managers of the project |
| Withdraw (reported in error) | the HSE managers of the project |
| Cancel | the person who reported it, the assigned investigator |
| Add note | the person who reported it, the assigned investigator |
| Acknowledge receipt | (nobody) |

There is no automatic reminder for a report that stays in a stage: that needs a scheduled server job, which this app does not have yet.

## PDF export

The report screen exports a PDF for the client or an authority: the number and stage, a summary, the event, the injury details, triage, investigation, closure, the linked actions, the full workflow history (overrides flagged with their justification), who acknowledged it, and how many evidence files are attached (never the links).

- **Injury details are in the file only for people who may read them** (HSE staff, the reporter, the investigator). The file is then marked CONFIDENTIAL on every page. For anyone else the file says they are restricted and holds none of the values.
- Text the built-in PDF fonts cannot draw, such as Arabic, appears as "?" and the file says how much was affected. The full text stays in the app.
- Every page carries the report number, who exported it and when, and "Page n of N". A printed copy can be out of date: the report in the app is the record.

## Defaults to confirm with the client's procedure

These are reasonable starting points, not facts about the client. Change them in `model.ts` and the screens and the database follow.

1. A root-cause analysis is required when the actual or the potential severity is 4 or more, or the classification is Major or Fatal.
2. Severity uses the 1 to 5 consequence scale of the risk matrix, and the potential severity cannot be lower than the actual one.
3. Who triages (takes for review, classifies, assigns): admin, org admin, hse manager, hse officer, never the reporter.
4. Who completes the investigation: the assigned investigator or an approver, with one of these roles: admin, org admin, hse manager, hse officer, supervisor, inspector, custom site lead.
5. Who closes: admin, org admin, hse manager, never the reporter and never the person who recorded the investigation.
6. Who sends back, reopens or cancels: admin, org admin, hse manager, with a written reason.
7. The reporter can withdraw a draft or submitted report with a reason (it becomes cancelled, it is not deleted).
8. Closing needs every linked action verified and closed; an approver can pass this in writing.
9. The investigation summary is at least 20 characters.
10. Anyone with a staff role (admin, org admin, hse manager, hse officer, supervisor, inspector, worker, custom site lead) can acknowledge receipt, once.
11. The report types that are observations, not incidents: Leadership Event, Positive Observation.
12. No statutory reporting deadlines are tracked. They depend on the authorities and the client's rules, which have not been provided.
13. A filed observation can be reopened by an approver, and then follows the investigation route. If an observation turns out to be an incident, the alternative is to report it again as an incident.
14. Injury details are readable by admin, org admin, hse manager, hse officer, the reporter and the investigator. Nobody else, including supervisors and site leads who are not the investigator.

## Upgrade of reports made before the new system

Until an administrator upgrades them, old reports (no number) can be read but not moved through the workflow, and nobody except an administrator can delete them. Run once, from the project folder. Use your real login email in place of YOUR_ADMIN_EMAIL (no `<` `>` brackets: Windows treats them as redirection).

```
node scripts/upgrade-incidents.mjs --email YOUR_ADMIN_EMAIL            # dry run: reads and reports only
node scripts/upgrade-incidents.mjs --email YOUR_ADMIN_EMAIL --apply    # writes, after you type UPGRADE
```

Each old report is upgraded in place, once. It keeps every field it has and gains a number (oldest first, by when it was made, not when the event happened), a first history entry saying it was upgraded, and database-stamped times. Its status, text, evidence and old audit trail are not touched. Each report is one transaction together with its number, so a number is never skipped or reused, and a run that stopped half way can be run again.

The dry run lists what it would skip and why: a report whose status is not one of `draft`, `submitted`, `under_review`, `investigation`, `pending_closure`, `closed`, `cancelled`, and a report that already has a `history` field (which the upgrade would replace). They are left for a person to look at.

Deploy order: publish the new rules and the new app together, then run the upgrade straight away. Between the two, old reports are read-only.

## What the database enforces, and what it does not

```
ENFORCED HERE   who may report and who may do each step (role; you cannot triage, take for review or close
                your own report; the person who recorded the investigation cannot close it); the signed
                triage / investigation / closure records stamped with server time; an append-only history;
                server-stamped times; numbers from the yearly counter; no deletion of a submitted report;
                acknowledgements added one at a time, by the person acknowledging; the one-off upgrade of
                old reports by administrators; personal injury details kept in a separate document that
                only HSE staff, the reporter and the investigator can read (made with the report, never
                changed, and never carried in the report itself).
NOT ENFORCED    that every linked action is closed before an incident closes (a rule cannot query other
                documents; the screen blocks it and an approver can pass it in writing), that the
                investigator is a real person of the organisation, that a root-cause analysis record
                exists (only that one is named), and the contents of the free-text fields beyond length.
                Reports made before the injury details were separated still carry them inside the report,
                readable by everyone who can read it. They are not moved.
```

## Known limits

- **Reports made before the injury details were separated still carry them inside the report**, readable by everyone who can read it, a read-only client viewer included. They are not moved: that was decided.
- **A draft is readable by everyone who can read the project's reports.** The app has no screen that saves a draft yet; reports are submitted when they are made.
- **The PDF cannot show Arabic.** Its built-in fonts draw Latin text only, so Arabic text in a report appears as "?" in the PDF (with a notice). Embedding an Arabic font is a later step.
- The data-subject export on the GDPR screen matches reports partly by fields they do not carry, and does not read the private injury documents. That is a later step.
- **Evidence photos** are stored as links to the upload service. These rules do not control who can open them.
- The dashboards and KPI screens still estimate man-hours (workers times average hours) instead of reading the Man-Hours log, so the injury rates they show are estimates. That is a later step.
- A report reopened after an upgrade (an old report that was closed) has no triage record, so no root-cause analysis is required of it automatically, and it has no investigator until an HSE person names one.
- The rules cannot check that the investigator is a real person of the organisation, or that the number printed on a report equals its counter value (only its format).
- The Firestore emulator cannot run in this setup, so the rules are tested with the in-repo interpreter (`tests/helpers/rulesSim.ts`) and by deploying; the first real use on the live database is the final test.

