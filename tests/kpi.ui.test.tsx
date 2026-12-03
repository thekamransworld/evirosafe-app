// The screens that show injury rates, rendered on the server with fixtures. NOT a browser. They must show real
// rates when hours are logged, "not available" when they are not (also when the organisation has an employee count),
// and never "NaN", "null" or "undefined".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';

const rts = (el: React.ReactElement) => renderToString(el).replace(/<!-- -->/g, '');
const visible = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

import { ctx } from './helpers/fakeContexts';
import { dayKey } from '../src/lib/manHours';
import { KpiDashboard } from '../src/components/kpi/KpiDashboard';
import { HseStatistics } from '../src/components/HseStatistics';
import { DragDropDashboard } from '../src/components/dashboard/DragDropDashboard';
import { ToastProvider } from '../src/components/ui/Toast';

(globalThis as any).window = { location: { href: 'http://localhost/' }, confirm: () => true, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const TODAY = dayKey(new Date());
const today = (type: string, over: Record<string, unknown> = {}) => ({ id: `r${Math.random()}`, type, status: 'submitted', org_id: 'org1', project_id: 'proj', occurred_at: `${TODAY}T00:00`, ...over });
const logged = (hours: number) => [{ id: 'm1', org_id: 'org1', project_id: 'proj', log_date: TODAY, hours_worked: hours, contractor_hours: 0, headcount: 50 }];

function setup(o: { hours?: any[]; reports?: any[]; employeeCount?: number | undefined } = {}) {
  const people = [{ id: 'u', name: 'U', role: 'ADMIN', org_id: 'org1', email: 'u@x.com', status: 'active', project_ids: ['proj'] }];
  ctx.app = { activeUser: people[0], usersList: people, activeOrg: { id: 'org1', name: 'Org', employee_count: 'employeeCount' in o ? o.employeeCount : 120 }, can: () => true };
  ctx.data = {
    reportList: o.reports ?? [], tbtList: [], inspectionList: [], actionItems: [], ptwList: [], trainingRecordList: [], trainingSessionList: [],
    projects: [{ id: 'proj', name: 'Tower A' }], manHoursEntries: o.hours ?? [],
  };
  ctx.modal = {};
}
const clean = (html: string) => { const t = visible(html); assert.ok(!/\b(NaN|Infinity|null|undefined)\b/.test(t), `no NaN, null or undefined on screen: ${(/.{30}\b(NaN|Infinity|null|undefined)\b.{30}/.exec(t) ?? [''])[0]}`); };

test('KPI dashboard: with no hours logged the rates are not shown, even when the organisation has an employee count', () => {
  for (const employeeCount of [120, undefined]) {
    setup({ reports: [today('Lost Time Injury (LTI)'), today('Near Miss')], employeeCount });
    const h = rts(<KpiDashboard />);
    assert.ok(h.includes('data-testid="kpi-no-hours"') && h.includes('no exposure hours logged'), `employee count ${employeeCount}`);
    for (const label of ['LTIFR', 'TRIFR', 'Near-Miss Rate', 'Severity Rate']) assert.match(h, new RegExp(`>${label}<[\\s\\S]{0,400}?>—<`), `${label} is a dash`);
    clean(h);
  }
});

test('KPI dashboard: with hours logged the rates are worked out from them, and nothing says "not available"', () => {
  setup({ reports: [today('Lost Time Injury (LTI)'), today('Lost Time Injury (LTI)', { status: 'cancelled' }), today('Near Miss')], hours: logged(200_000) });
  const h = rts(<KpiDashboard />);
  assert.ok(!h.includes('kpi-no-hours') && h.includes('exposure hours logged') && !h.includes('no exposure hours logged'));
  assert.match(h, />LTIFR<[\s\S]{0,400}?>5\.00</, 'one lost-time injury in 200,000 hours is 5 per 1,000,000 (the cancelled one is not counted)');
  assert.match(h, />Near-Miss Rate<[\s\S]{0,400}?>5\.00</);
  assert.match(h, />Severity Rate<[\s\S]{0,400}?>—</, 'lost days are not recorded, so the severity rate is not available');
  assert.ok(h.includes('Not available: lost days are not recorded for every lost-time injury'));
  clean(h);
});

test('KPI dashboard: the benchmark figures say they are illustrative, and the training figure is not made up', () => {
  setup({ reports: [today('Near Miss')], hours: logged(200_000) });
  const h = rts(<KpiDashboard />);
  assert.ok(h.includes('Illustrative industry figure (unverified)'));
  assert.ok(!h.includes('>Industry: '), 'no bare "Industry:" figure');
  assert.ok(!h.includes('82'), 'the old hard-coded training figure is gone');
});

test('HSE statistics: rates come from the log, per 1,000,000 hours; without it they are dashes and the score is not computed', () => {
  setup({ reports: [today('Lost Time Injury (LTI)')], hours: logged(200_000) });
  let h = rts(<ToastProvider><HseStatistics /></ToastProvider>);
  assert.match(h, /LTIFR/); assert.ok(h.includes('per 1M hours, year to date') && !h.includes('No man-hours logged'));
  assert.ok(!h.includes('LTIR') || h.includes('KPI vs Industry Benchmark'), 'the old per-200,000 names are only in the labelled benchmark panel');
  assert.ok(h.includes('Illustrative OSHA-scale figures (unverified)'));
  clean(h);
  setup({ reports: [today('Lost Time Injury (LTI)')], employeeCount: 120 });
  h = rts(<ToastProvider><HseStatistics /></ToastProvider>);
  assert.ok(h.includes('No man-hours logged'));
  assert.match(h, />—<\/p><p[^>]*>LTIFR</);
  assert.match(h, />—<\/p><p[^>]*>Safety Score</, 'the composite score needs rates');
  assert.ok(h.includes('No man-hours logged') && !h.includes('per 1M hours, year to date'));
  clean(h);
});

test('dashboard: the rate widgets show dashes and say why when no hours are logged, numbers when they are', () => {
  setup({ reports: [today('Lost Time Injury (LTI)')], employeeCount: 120 });
  let h = rts(<DragDropDashboard />);
  assert.ok(h.includes('Not available: no man-hours logged'), 'without hours');
  assert.match(h, />LTIFR<(?:(?!line-height:1\">)[\s\S]){0,1500}line-height:1\">—</, 'the LTIFR widget\'s own value is a dash');
  clean(h);
  setup({ reports: [today('Lost Time Injury (LTI)')], hours: logged(200_000) });
  h = rts(<DragDropDashboard />);
  assert.ok(!h.includes('Not available: no man-hours logged'));
  assert.match(h, />LTIFR<(?:(?!line-height:1\">)[\s\S]){0,1500}line-height:1\">5\.00</, 'the LTIFR widget\'s own value is 5.00');
  clean(h);
});

test('guard: the monthly rate on the statistics screen is per 1,000,000 hours (charts are not drawn by a server render)', () => {
  const hse = readFileSync(resolve(process.cwd(), 'src/components/HseStatistics.tsx'), 'utf8');
  assert.ok(hse.includes('lti * 1000000 / hrs'), 'the monthly LTIFR is per 1,000,000 logged hours');
  assert.ok(!/200000\s*\/\s*(hrs|hours)/.test(hse), 'no rate on this screen is worked out from a per-200,000 estimate');
});
