# Dependency advisories (checked 15 December 2026)

`npm audit --omit=dev` went from 2 critical and 6 high findings to 5 high findings with two causes, below. None of the
flagged code was reachable in the deployed app as far as the code and the browser bundle show: jsPDF's risky features
(`html()`, forms, scripts, annotations, user-supplied GIF or BMP images, opening a new window) are not used; the
Node-only libraries (`undici`, `@grpc/grpc-js`, `websocket-driver`, `protobufjs`) are not in the browser build.

## Upgraded

- jsPDF 4.2.1 and jspdf-autotable 5.0.9. Ten sample documents (permit, certificate, competency record, incident, tables,
  report, KPI, compliance, and an image page) were drawn with the old and the new versions: every page is identical.
  Version 5 of the table plugin no longer attaches itself, so `src/lib/exportUtils.ts` calls `applyPlugin`.
- dompurify 3.5.0 and lodash 4.18.1 (inside the existing ranges), fflate 0.8.3, websocket-driver 0.8.3, `@grpc/grpc-js` 1.9.16.
- `undici` 6.29.1 through `overrides` in `package.json` (Firebase 10 pins the old one exactly).

Only versions published at least two weeks earlier were taken.

## Still flagged, accepted for now

| Package | Why | Revisit |
| --- | --- | --- |
| `@grpc/grpc-js` (and `firebase`, listed because of it) | The holes are in gRPC server code. The Firestore client never runs a server and the library is not in the browser build. Firestore pins this version. | When Firebase is upgraded to a newer major |
| `xlsx` | No fixed version on npm. The holes are in reading files; the app only writes spreadsheets, and `tests/dependencies.test.ts` fails if any code reads one. | Before any import-from-Excel feature |

Do not run `npm audit fix --force`: it upgrades across major versions unchecked, and jsPDF's upgrade alone breaks the four
table exports unless the code is changed too.

## Developer tools (not shipped)

The Vite dev server in use (5.4) has open advisories, one of which can leak a Windows login hash while it runs. They are
fixed only in a newer major Vite, which also needs a newer `vite-plugin-pwa`.
