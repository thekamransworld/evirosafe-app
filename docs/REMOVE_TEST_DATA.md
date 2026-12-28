# Removing test data

Run the report, remove by hand, run the report again. There is no undo: on the free plan the database keeps no backup of its own. So nothing here is removed by a script. Every deletion is one you make yourself in the Firebase console, after reading what it holds.

## 0. Back up first (read-only)

    node scripts/backup.mjs --email YOUR_ADMIN_EMAIL

Carry on only if it ends with **Backup complete**. It writes one file per collection into a new folder under `evirosafe-backups` in your user folder, and refuses a folder inside the project. Run it from time to time even when you are not deleting anything.

Not copied: `ptw_public`, `certificate_verifications`, `notifications`, `users_by_uid` (the rules let nobody list them). Photos are links, not files. It is a copy to read from, not a one-click restore. **The files hold personal and injury data:** keep them off shared drives and out of any zip you upload.

## 1. The report (read-only)

    node scripts/org-footprint.mjs --email YOUR_ADMIN_EMAIL

Type your real login email in place of YOUR_ADMIN_EMAIL (no < > brackets: Windows treats them as redirection) and the platform ADMIN's password when asked (it is not shown). Add `--keep ORG_ID` for every organisation besides your own that must stay.

The script has no write call (a test checks that). For every organisation it shows one of:

- **KEEP**: your own organisation, or one named with `--keep`.
- **EMPTY SHELL**: only the organisation document exists; nothing else carries its id.
- **HAS DATA**: each collection and how many documents. For these it also lists the people (the users record id, email, role, and `auth_uid`, the id of the sign-in account).
- **NO DATA FOUND, but a collection could not be counted**: the database refused a count, so the report cannot call it empty. The refused collections are named at the end.

It also shows documents whose `org_id` is not an existing organisation (left behind by one removed earlier), documents with no `org_id` at all, and, inside the organisations you keep, the old inspections, audits and checklist runs.

## 2. Remove a test organisation by hand (Firebase console, Firestore Database)

Only organisations you are sure are test data. Never your own and never one marked KEEP.

1. **HAS DATA:** for each collection the report lists, delete the documents whose `org_id` is that organisation (filter the collection by `org_id`, then delete them).
2. **People:** for each person listed, delete the document `users/ID`, then `users_by_uid/AUTH_UID` (the pointer: the app cannot list pointers, so the report cannot count them), then the account under Authentication, Users.
3. **Last:** delete `organizations/ORG_ID`.

If you had chosen that organisation in the "Managing" switch, the app drops the stale choice by itself on the next load.

## 3. Check

Run the report again. The organisation must be gone from the list, and the line "Documents whose org_id is not an existing organisation" must show nothing for it.

## The old test records inside the organisation you keep

The report lists the old inspections (records without a `number`), audits and checklist runs by id. The numbered screens never show them, so they can wait until after go-live; remove them the same way: collections `inspections`, `audits` and `checklist_runs`. **Never remove an inspection that has a `number`** (INS-, AUD- or CHK-): those are the numbered inspections, and the report only counts them.
