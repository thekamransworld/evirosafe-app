// What the dependency upgrade must not break, and the one flagged library that is only safe because of how it is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsPDF } from 'jspdf';
import { exportTableToPdf } from '../src/lib/exportUtils';

test('the table export still draws its table (since jspdf-autotable 5 the plugin is attached by hand)', async () => {
  const api = (jsPDF as any).API;
  const had = Object.prototype.hasOwnProperty.call(api, 'save');
  const real = api.save;
  let pdf = '';
  api.save = function (this: any) { pdf = this.output(); return this; };
  try {
    await exportTableToPdf([{ a: 'Scaffold tag missing' }], [{ key: 'a', label: 'Finding', width: 60 }] as any, 'x', { title: 'Actions', orgName: 'Org' } as any);
  } finally {
    if (had) api.save = real; else delete api.save;
  }
  assert.match(pdf, /Scaffold tag missing/);
});

const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(e => (e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));

test('spreadsheets are only written, never read: the xlsx library has holes when reading and no fix on npm', () => {
  // Any file that uses xlsx may not call its reading functions, whatever the import is called.
  const reading = sources('src').filter(f => {
    const text = readFileSync(f, 'utf8');
    return /['"]xlsx['"]/.test(text) && /\b(read|readFile|readSync)\s*\(|\bsheet_to_\w+/.test(text);
  });
  assert.deepEqual(reading, [], 'replace xlsx before reading any spreadsheet (docs/DEPENDENCIES.md)');
});

// ─── the build tools (docs/DEPENDENCIES.md) ────────────────────────────────

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages as Record<string, { version?: string }>;
const parts = (v: string) => v.split('.').map(n => parseInt(n, 10) || 0);
const atLeast = (v: string, min: string) => { const a = parts(v), b = parts(min); for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0); return true; };

test('the dev server is a Vite without the open advisories (6.4.6 or newer on the 6 line, or a later major)', () => {
  const v = lock['node_modules/vite']?.version ?? '0';
  assert.ok(parts(v)[0] > 6 || (parts(v)[0] === 6 && atLeast(v, '6.4.6')), `vite ${v}: remote code execution on a network-exposed dev server, and more`);
});

test('vite-plugin-pwa is a release that supports the Vite in use (1.0 or newer)', () => {
  const v = lock['node_modules/vite-plugin-pwa']?.version ?? '0';
  assert.ok(atLeast(v, '1.0.0'), `vite-plugin-pwa ${v}`);
});

test('rollup stays at 4.53.3 while vite.config.ts uses the object form of manualChunks: newer rollups empty the react-core chunk', () => {
  if (!/manualChunks:\s*\{/.test(readFileSync('vite.config.ts', 'utf8'))) return; // written as a function: no constraint
  assert.equal(lock['node_modules/rollup']?.version, '4.53.3', 'a newer rollup changes the chunk layout (docs/DEPENDENCIES.md, Developer tools): write manualChunks as a function and check the app in a browser first');
});
