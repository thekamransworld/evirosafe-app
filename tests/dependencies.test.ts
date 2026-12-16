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
