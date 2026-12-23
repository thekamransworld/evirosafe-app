// Numbers on a screen come from data, or say "not available": nothing is typed in, and nothing carries a "mock" marker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { hoursSoFar } from '../src/lib/manHours';

const ROOT = process.cwd();
const sources = (dir: string): string[] => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
});
const rel = (p: string) => p.slice(ROOT.length + 1).split(sep).join('/');
const project = readFileSync(join(ROOT, 'src/components/ProjectDetails.tsx'), 'utf8');
const tiles = project.split('\n').filter(l => l.includes('<StatBox '));

test('the project page shows no typed-in figure: no fixed score, no fixed hours, no made-up change from last month', () => {
  assert.ok(tiles.length >= 6, 'the stat tiles are there');
  assert.ok(!/safetyScore:\s*\d/.test(project), 'a fixed safety score');
  assert.deepEqual(tiles.filter(l => /\bvalue="[\d,.%]+"/.test(l)), [], 'a figure typed into a tile');
  assert.deepEqual(tiles.filter(l => /\bchange=\{/.test(l)), [], 'a change figure on a tile: there is no data behind it');
});

test('the project page takes its hours from the Man-Hours log and says "not available" when nothing is logged or known', () => {
  assert.match(project, /hoursSoFar\(manHoursEntries, project\.id\)/);
  assert.match(project, /stats\.hoursLogged === null \? 'not available'/);
  assert.match(project, /<StatBox label="Safety Score" value="not available"/);
});

test('no source line carries a "mock" marker', () => {
  const marked = sources(join(ROOT, 'src')).flatMap(f => readFileSync(f, 'utf8').split('\n').map((l, i) => (/\/\/\s*mock\b/i.test(l) ? `${rel(f)}:${i + 1}` : '')).filter(Boolean));
  assert.deepEqual(marked, []);
});

test('hoursSoFar: everything logged for a project, nothing estimated', () => {
  const log = [
    { project_id: 'p1', log_date: '2026-03-01', hours_worked: 80, contractor_hours: 20, headcount: 10 },
    { project_id: 'p1', log_date: '2026-03-02', hours_worked: '40', contractor_hours: 0, headcount: 5 },
    { project_id: 'p2', log_date: '2026-03-02', hours_worked: 999, contractor_hours: 0, headcount: 3 },
    { project_id: 'p1', log_date: '', hours_worked: 500, contractor_hours: 0 },
    { project_id: 'p1', log_date: '2026-03-03', hours_worked: 0, contractor_hours: 0 },
    { project_id: 'p1', log_date: '2026-03-04', hours_worked: 'abc', contractor_hours: -5 },
  ];
  const p1 = hoursSoFar(log, 'p1');
  assert.deepEqual([p1.hours, p1.entries, p1.workers], [140, 2, 5]);
  assert.equal(hoursSoFar(log, 'p2').hours, 999);
  assert.equal(hoursSoFar(log, 'p3').entries, 0, 'nothing logged: the screen says "not available"');
  assert.equal(hoursSoFar(null, 'p1').entries, 0);
  assert.equal(hoursSoFar([], 'p1').hours, 0);
  assert.equal(hoursSoFar(log).hours, 1139, 'no project: all of them');
});
