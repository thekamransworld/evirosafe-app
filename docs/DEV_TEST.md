# Test project: try the new inspections screens without touching real data

`npm run dev:test` runs the app on your PC against a second, empty Firebase project, with the new screens switched on.
Both `dev:test` and `dev:rules` stop if `devtest/.env.local` is missing, incomplete or names the real project.

## Once

1. Open console.firebase.google.com, add a project called EviroSafe Test, Google Analytics off. Stay on the free plan.
2. Build, Authentication, Get started, Email/Password, Enable, Save.
3. Build, Firestore Database, Create database, pick a location, **Start in production mode**.
4. Project settings (gear), General, Your apps, the web button `</>`, register the app. Keep the `firebaseConfig` values open.
5. In cmd, one line at a time:

```
cd /d D:\Evirosafe\evirosafe
mkdir devtest
notepad devtest\.env.local
```

Paste these six lines, put each value from step 4 after its `=` with no quotes or commas, and save:

```
VITE_FIREBASE_API_KEY=
VITE_FIREBASE_AUTH_DOMAIN=
VITE_FIREBASE_PROJECT_ID=
VITE_FIREBASE_STORAGE_BUCKET=
VITE_FIREBASE_MESSAGING_SENDER_ID=
VITE_FIREBASE_APP_ID=
```

6. Send the rules and the database indexes to the test project: `npm run dev:rules`. The indexes take a few minutes to
   build; until then some lists (notifications, the activity log) show errors.
7. Make the first administrator by hand. In Firestore Database: Start collection, collection ID `users`, document ID
   `dev_admin`, then four fields, all of type string:

| Field | Value |
| --- | --- |
| email | an address you can read mail at (a plus address of your own mailbox works) |
| org_id | org_dev |
| role | ADMIN |
| status | invited |

## Each time

Run `npm run dev:test` and open http://localhost:5174. The first time, choose **Activate your account**, use the address
from step 7 with any password of 6 or more characters. Firebase emails you a link: open it, come back, and the app continues.

The test project is empty, so the app shows its built-in demo organisation name, projects and checklists. That is expected.

## What to try

- Inspections, new, start it yourself. Fail one item, fill in the finding, add a photo, submit, then close it
  (closing your own record as administrator asks for a justification).
- Three findings: in a record in the first demo project, fail three items, give each a finding, submit. Actions shows exactly
  three new actions for it.
- Send back: as `dev_reviewer` (see below), open that record and choose "Send back to the conductor" with a reason. As
  administrator it is In progress again, with the reason in its history. Submit again: still three actions, not six. A finding that has
  an action is locked: change the action itself in Actions.
- Close by someone else: as `dev_reviewer`, close it. No justification is asked for.
- Worker: add a `users` document `dev_worker` like `dev_reviewer` below, but with role WORKER. As the worker: new quick check,
  pass every item, Complete: it closes. Start another, fail one item and write its finding: the button is now "Send to a
  reviewer". Send it. As `dev_reviewer`, open it and "Raise actions and close": one action per finding, and the worker is told.
  Once, "Send back" instead: the worker can change the finding and send it again.
- Do this one last, because it replaces the demo projects: as administrator add two real projects. In the console, set
  `project_ids` to the ID of one of them on both `users/dev_worker` and the `users_by_uid` document that points to it. As the
  worker, reload and start a quick check: only that project is offered. As administrator both still are.
- On a phone on the same Wi-Fi: run `npm run dev:test -- --host` and open the "Network" address it prints (allow it in
  Windows Firewall). Turn on airplane mode, answer two items, turn it off: the line under the score should end at "Saved."
  Keep the page open meanwhile: over plain http the phone does not keep a copy of the app. Use `--host` only on a network
  you trust and stop the server afterwards: the Vite dev server you have now has a known hole that can leak your Windows
  login hash while it runs (`npm audit`: launch-editor), fixed only in a newer Vite.
- Sideways and long text, dark mode, a checklist with many items.

## Good to know

- Photos still upload to your real Cloudinary account. Delete test photos there.
- Do not stop at the administrator, who is exempt from the project limits. Add a `users` document `dev_reviewer`
  (an email you can read, org_id org_dev, role HSE_MANAGER, status invited, and `project_ids` of type **array** holding
  the one string `proj_1`), activate it in a private window, and review a record you created in the first demo project.
- If `npm run dev:rules` reports an error, send it to Claude: it is the first time these rules meet Google's compiler.
