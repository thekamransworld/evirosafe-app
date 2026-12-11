# Identity lock: the pointer, the users, the organisations

Every other rule in `firestore.rules` asks one question first: who is calling? The answer is the pointer, `users_by_uid/{authUid}` = `{ docId, org_id, role, project_ids }`. Whatever the pointer says is what the person is.

Before this lock the owner could write anything into their own pointer, and could edit their own `users` record, role included: any signed-in person could make themselves a platform ADMIN. An organisation administrator could invite a platform ADMIN. Anyone signed in could create an organisation.

## The model

The `users` record is the truth. Only an administrator writes its role, organisation and projects. The pointer is only ever an exact copy of the record that is the person's own. `tests/identity.rules.sim.test.ts` runs the real rules text against all of this.

| Who | May |
| --- | --- |
| Any person | read their own pointer; change their own profile fields (name, phone, department, preferences, avatar, anything not listed below); claim their own invite once (status becomes active, auth_uid becomes their account, name); write their pointer as an exact copy of their own record |
| Any person, never | change id, org_id, email, role, project_ids, auth_uid or status of their own record (the claim aside); write a pointer that says more than the record, or that copies somebody else's record |
| Organisation administrator (ORG_ADMIN) | invite into their own organisation (status invited, no account yet); change a record of their organisation, never its account link or its organisation; rewrite or delete the pointer of a person of their organisation; remove a record; create an organisation |
| Platform ADMIN | the same in every organisation |
| The ADMIN role | given, taken away, or its holder's record or pointer changed, only by a platform ADMIN. An ORG_ADMIN cannot make one. |

## What the app does

No flow changed. Sign-up creates the account, finds the invite by email, activates the record (status, auth_uid, name) and writes the pointer, in that order. Inviting is `handleInviteUser`. A role or project change is `handleUpdateUser`: the record, then the pointer. Removing a person is `handleDeleteUser`: the record, then the pointer.

Before this lock an administrator's pointer write (and the pointer delete on removal) was refused, because only the owner could write a pointer. A role change updated the record but not the pointer, and the app reported a failure. Now it works and takes effect at once.

`AddUserModal` and `People` no longer offer the ADMIN role, or the menu for an ADMIN's record, to an ORG_ADMIN (`src/lib/identity.ts`; a test proves it matches the rules for every pair of roles).

## Not covered

- Sign-up does not verify the email: the invite goes to whoever signs up first with the invited address. Fix: require a verified email at the claim.
- Pointers written before this change are not re-checked. A person whose pointer differs from their record keeps the pointer's powers until it is rewritten. Administrators cannot read pointers, so drift cannot be listed from the app.
- People removed before this change still have their pointer (the old rule refused the administrator's delete), and their Firebase Auth account can still sign in, so they keep their old role. In the console, delete each `users_by_uid` document whose `docId` has no `users` record.
- An administrator can still make a mistake (the wrong role); the lock stops people granting themselves.
- Proven by the in-repo interpreter and by 62 mutants of these rules (61 caught; the survivor is equivalent, the organisation is protected twice). The emulator test file is stale and not run.

## Roll out

Rules only: `firebase deploy --only firestore:rules`. The two screen changes are optional and safe in either order. Live checks:

1. Sign in as yourself: the app loads and People lists everyone.
2. Invite a test worker, sign up in a private window: the app loads for them.
3. Change that person's role: no "Failed to save changes" toast; after they reload, the new role applies.
4. Remove them: the record and the pointer are both gone (check the console).

Roll back: restore the previous `firestore.rules` (`git checkout`) and deploy again.
