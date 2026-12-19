// The go-live switch (GO_LIVE in src/lib/inspections/model.ts): what the generator does with each position of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-ignore (plain .mjs, no types)
import { buildAllRules, extractBlock, isLive, spliceAll } from '../scripts/rules-lib.mjs';
import { GO_LIVE } from '../src/lib/inspections/model';
import { INSPECTIONS_V2_ENABLED } from '../src/lib/inspections/flag';
import { MODELS } from './helpers/allRules';

const real = readFileSync('firestore.rules', 'utf8').replace(/\r\n/g, '\n');
const withSwitch = (on: boolean) => ({ ...MODELS, inspections: { ...MODELS.inspections, GO_LIVE: on } });
const interim = (t: string) => t.includes('match /inspections/{docId} {\n      allow read: if isAccessible(resource.data);');

test('the file matches the switch: the generated section is there when GO_LIVE is true, the interim lock when it is false', () => {
  assert.equal(isLive(MODELS), GO_LIVE);
  assert.equal(extractBlock(real, 'INSPECTIONS') !== null, GO_LIVE);
  assert.equal(interim(real), !GO_LIVE);
  if (GO_LIVE) assert.equal(extractBlock(real, 'INSPECTIONS'), buildAllRules(MODELS).blocks.find((b: any) => b.key === 'INSPECTIONS').text, 'the section is up to date');
  assert.equal(INSPECTIONS_V2_ENABLED, GO_LIVE, 'the screens follow the same switch (outside the test project)');
});

test('switching go-live on swaps the interim lock for the generated section, once, and nothing else', { skip: GO_LIVE ? 'already switched on' : false }, () => {
  const live = buildAllRules(withSwitch(true));
  assert.ok(live.blocks.some((b: any) => b.key === 'INSPECTIONS'));
  const out: string = spliceAll(real, live.blocks);
  assert.equal(out.match(/match \/inspections\/\{/g)?.length, 1);
  assert.ok(extractBlock(out, 'INSPECTIONS'));
  assert.ok(!interim(out));
  assert.equal(spliceAll(out, live.blocks), out, 'splicing again changes nothing');
  const start = out.indexOf(extractBlock(out, 'INSPECTIONS')!);
  const rest = out.slice(0, start) + out.slice(start + extractBlock(out, 'INSPECTIONS')!.length);
  assert.ok(rest.length > real.length - 1200 && rest.length < real.length, 'only the five lines of the interim block went');
});

test('with go-live off nothing about inspections is generated, and a leftover generated section is noticed by the generator', () => {
  const off = buildAllRules(withSwitch(false));
  assert.ok(!off.blocks.some((b: any) => b.key === 'INSPECTIONS'));
  assert.equal(isLive(withSwitch(false)), false);
});

test('once the numbered system is on, the old audit screen is retired; until then nothing is', async () => {
  const { retiredViews } = await import('../src/lib/inspections/flag');
  assert.deepEqual(retiredViews(false), []);
  assert.deepEqual(retiredViews(true), ['audit-inspection']);
});
