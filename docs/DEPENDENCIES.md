# Dependency advisories (checked 15 December 2026; build tools 24 December 2026)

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
- Vite 6.4.6 (was 5.4.21) and vite-plugin-pwa 1.3.0 (was 0.19.8), with esbuild 0.25. The dev server's advisories are closed: remote code execution when the server is reachable from the network, the path traversal in optimised-dependency maps, and the Windows login-hash leak through `launch-editor`. Of the 169 packages whose version changed in `package-lock.json`, none is in the production tree: the browser bundle is built from the same libraries as before. `npm audit` over the whole tree went from 63 findings (4 critical, 30 high) to 54 (3 critical, 25 high); the production list did not change. One visible difference in the build: the page now also preloads the charts chunk (421 KB) at start, because Vite 6 puts a shared helper there; the service worker precaches all 31 files anyway.

Only versions published at least two weeks earlier were taken.

## Still flagged, accepted for now

| Package | Why | Revisit |
| --- | --- | --- |
| `@grpc/grpc-js` (and `firebase`, listed because of it) | The holes are in gRPC server code. The Firestore client never runs a server and the library is not in the browser build. Firestore pins this version. | When Firebase is upgraded to a newer major |
| `xlsx` | No fixed version on npm. The holes are in reading files; the app only writes spreadsheets, and `tests/dependencies.test.ts` fails if any code reads one. | Before any import-from-Excel feature |

Do not run `npm audit fix --force`: it upgrades across major versions unchecked, and jsPDF's upgrade alone breaks the four
table exports unless the code is changed too.

## Developer tools (not shipped)

What `npm audit` still flags in the whole tree is tooling that runs on your machine against your own files:

| Package | Why | Revisit |
| --- | --- | --- |
| `firebase-tools` (the `firebase` command, with its `cross-spawn`, `tar`, `proxy-addr`, `basic-ftp`) | Used for `firebase deploy` and the test-project scripts; not shipped. The fix is a new major (16). | When you next upgrade the command |
| `jsdom` (test-only, pinned) and `@firebase/rules-unit-testing` (the stale emulator test) | Tests only. | With the emulator test, or the next jsdom major |
| `rollup` 4.53.3 | Advisory: arbitrary file write through crafted output file names while building; our build only emits our own file names. It stays at 4.53.3 because every Rollup I tried from 4.59.0 (the first fixed one) up to 4.70.2 leaves the `react-core` manual chunk of `vite.config.ts` empty, and React ends up in another chunk. A test fails if the lock moves. | When `manualChunks` is written as a function and the app has been checked in a browser |
| `postcss` and some other build-time packages | Patch-level advisories on code that only reads our own CSS and source maps. `npm audit fix` (not forced) fixes them, but it also moves Rollup, so it needs a separate, checked change. | Any time |

Do not run `npm audit fix` or `npm update` without reading the diff of `package-lock.json`: they move Rollup.
