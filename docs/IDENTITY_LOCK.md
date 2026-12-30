# Identity lock: the pointer, the users, the organisations

Every other rule in `firestore.rules` asks one question first: who is calling? The answer is the pointer, `users_by_uid/{authUid}` = `{ docId, org_id, role, project_ids }`. Whatever the pointer says is what the person is.

Before this lock the owner could write anything into their own pointer, and could edit their own `users` record, role included: any signed-in person could make themselves a platform ADMIN. An organisation administrator could invite a platform ADMIN. Anyone signed in could create an organisation.

## The model

The `users` record is the truth. Only an administrator writes its role, organisation and projects. The pointer is only ever an exact copy of the record that is the person's own. `tests/identity.rules.sim.test.ts` runs the real rules text against all of this.

| Who | May |
| --- | --- |
| Any person | read their own pointer; change their own profile fields (name, phone, department, preferences, avatar, anything not listed below); claim their own invite once (status becomes active, auth_uid becomes their account, name); write their pointer as an exact copy of their own record |
| Any person, never | change id, org_id, email, role, project_ids, auth_uid or status of their own record (the claim aside); write a pointer that says more than the record, or that copies somebody else's record |
| Organisation administrator (ORG_ADMIN) | invite into their own organisation (status invited, no account yet); change a record of their organisation, never its account link or its organisation; rewrite or delete the pointer of a person of their organisation; remove a record; change the profile of their own organisation (name, branding, timezone, languages, industry, country, contact and operating details), never its plan, status, slug, domain, metrics or id; never create or remove an organisation |
| Platform ADMIN | the same in every organisation; create, change (any field) and remove organisations |
| The ADMIN role | given, taken away, or its holder's record or pointer changed, only by a platform ADMIN. An ORG_ADMIN cannot make one. |

## Verified email

Anyone can sign up with any address, so an address the account has not verified proves nothing. Claiming an invite, linking an old record that was never linked to an account, and reading an invite by email all need `request.auth.token.email_verified == true` (`userIsAccount`, and the read rule of `users`). A person whose record already names their account (`auth_uid`) needs no verification: nobody who signed up before this change is locked out, verified or not (a test proves it for every role). Google accounts arrive verified.

## What the app does

Sign-up (`startActivation` in `src/services/accountService.ts`) creates the account and Firebase emails a verification link. Until the person has opened it, the app shows `VerifyEmailScreen` instead of the app (everybody who already has a pointer, or a record that names their account, skips this). Then `claimInvite` finds the invite by email, activates the record (status, auth_uid, name) and writes the pointer, in that order; the app reloads once so the data providers see the new pointer. A person linked before records named their account is found through their pointer (`AuthSync`). Inviting is `handleInviteUser`. A role or project change is `handleUpdateUser`: the record, then the pointer.

Before this lock an administrator's pointer write (and the pointer delete on removal) was refused, because only the owner could write a pointer. A role change updated the record but not the pointer, and the app reported a failure. Now it works and takes effect at once.

`AddUserModal` and `People` no longer offer the ADMIN role, or the menu for an ADMIN's record, to an ORG_ADMIN (`src/lib/identity.ts`; a test proves it matches the rules for every pair of roles).

## The organisations

Only the platform ADMIN creates or removes an organisation. An ORG_ADMIN changes the profile of their own organisation and nothing else (`orgProfileOnly` in `firestore.rules`: name, timezone, languages, branding, industry, country, contact and operating details), never its plan, seats, status, slug, domain, metrics, creation date or id. Before this an ORG_ADMIN could delete the organisation they run (its people and records stay behind, orphaned), un-suspend it, give it a plan, or create organisations they cannot belong to.

`Organizations` shows Add Organization to the platform ADMIN only (`canCreateOrganization` in `src/lib/identity.ts`; a test proves it matches the rules for every role). The app itself never updates or deletes an organisation: removing one is done by hand in the console.

The platform ADMIN's "Managing" switch is checked against the organisations that really exist on every load (`src/lib/adminOrgSwitch.ts`, the only file that knows the storage key). A choice that points at a deleted organisation is dropped and their own organisation is used, instead of lists that come back silently empty.

Proven by the in-repo interpreter against the real rules text (an honest write plus one change, for every field and every role) and by 34 mutants of these rules and of the switch, all caught. Not run against real Firestore: the first real compile is `npm run dev:rules` on the test project.

## Isolation between organisations

`tests/rules.isolation.test.ts` runs the real rules text through the interpreter for every collection (47) and every role of two organisations: no role reads, creates, changes or removes a document of another organisation. The only collections readable across organisations are `certificate_verifications` and `ptw_public`, which are get-by-code and get-by-token (random tokens made with `crypto.getRandomValues`), never a list. The shape-checked collections (reports, permits, actions, inspections, counters) refuse a minimal document from everybody, so for them the write checks show nothing; their own suites prove their scoping with real documents.

**Reading narrowed on purpose (privacy).** Nine registers are no longer readable by every member of an organisation. `data_breaches`, `dsar_requests`, `processing_activities` and `retention_policies` (personal data and legal registers) are read by the people who write them: ADMIN, ORG_ADMIN, HSE_MANAGER. `ffd_assessments` (fitness for duty: health data), `legal_compliance_items`, `compliance_tracking`, `rca_records` and `audit_logs` are read by reviewers: ADMIN, ORG_ADMIN, HSE_MANAGER, HSE_OFFICER, SUPERVISOR, INSPECTOR, CUSTOM_SITE_LEAD. A worker or a client viewer reads none of them. The menu already showed these modules only to supervisors and above, so nobody who uses them loses anything. `src/lib/readAudience.ts` holds the same table for the loader, which no longer asks for what the database would refuse, and one collection that cannot be read no longer stops the others from loading (before, a single refusal aborted the whole load).

**Projects and training records.** Everyone but ADMIN and ORG_ADMIN reads only the projects in their sign-in pointer's `project_ids`, one document at a time (a list query is refused), so a person with no project assigned sees none. Training records are read by the organisation's staff; anyone else, such as a client viewer, reads only their own. Workers can therefore still read colleagues' records: a worker activating a permit has its team's certificates checked on their own device, and narrowing their read would block that step.

**Debt that remains, pinned by the same test.** Still readable by every member whatever their role or project (11): `audits`, `checklist_templates`, `chemicals`, `contractor_companies`, `controlled_documents`, `corrective_actions`, `emergency_drills`, `emergency_plans`, `ppe_items`, `signs`, `training_courses`. Most are reference material that workers need (signs, chemicals, templates, plans, PPE, courses). `projects` and `training_records` were narrowed (above) and are not yet tried with a restricted account on a real database. Changing the list is a decision: change the rules, then the list in the test.

## Not covered

- Verification emails go to whatever address is typed on the activation screen, sent by Firebase from its own address under its own limits. Someone can make Firebase mail an address they do not own. An uninvited person who verifies keeps an unlinked Firebase account (harmless; "Wrong address? Start over" deletes it).
- Reading an invite by email relies on Firestore ignoring the error from the first clause of the read rule (invites carry no `auth_uid`). It worked that way before; the in-repo interpreter does not model it, so the test reads an invite that says `auth_uid: null`.
- Pointers written before this change are not re-checked. A person whose pointer differs from their record keeps the pointer's powers until it is rewritten. Administrators cannot read pointers, so drift cannot be listed from the app.
- People removed before this change still have their pointer (the old rule refused the administrator's delete), and their Firebase Auth account can still sign in, so they keep their old role. In the console, delete each `users_by_uid` document whose `docId` has no `users` record.
- An administrator can still make a mistake (the wrong role); the lock stops people granting themselves.
- Proven by the in-repo interpreter and by 62 mutants of these rules (61 caught; the survivor is equivalent, the organisation is protected twice). The emulator test file is stale and not run.

## Roll out

**Order matters: the screens first, then the rules.** With the new rules and the old screens, a new invitee could not activate (the old sign-up claims before the address is verified). With the new screens and the old rules, everything works.

1. Push the client (Vercel deploys). Reload the installed app once so it does not run the old screens from its cache.
2. Deploy the rules: `firebase deploy --only firestore:rules`.

Live checks, with a mailbox you can read (a plus address of your own works):

1. Sign in as yourself: the app loads and People lists everyone. Nothing about verification is asked of you.
2. Invite a test worker with that address and activate it in a private window: the verify screen appears and the email arrives. Open the link, return to the app: it continues and loads.
3. Activate with an address that was never invited: after verifying, "No invitation for this email".
4. Change that person's role: no "Failed to save changes" toast; after they reload, the new role applies.
5. Remove them: the record and the pointer are both gone (check the console).

Roll back: restore the previous `firestore.rules` (`git checkout`) and deploy again. The new screens work with either rules.

**Organisation rules.** No order constraint: the app writes an organisation only when the platform ADMIN adds one. Try them on the test project first (`npm run dev:rules`), then `firebase deploy --only firestore:rules`. Live check as the platform ADMIN: Organizations still lists everything and Add Organization still works. As an ORG_ADMIN there is no Add Organization button.
