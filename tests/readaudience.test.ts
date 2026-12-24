// Who may read the nine narrowed registers, as the loader sees it, and the loader's own guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIENCES, NARROWED_READS, mayLoad } from '../src/lib/readAudience';

test('mayLoad: a narrowed register needs its role; everything else loads for every role, known or not', () => {
  assert.equal(mayLoad('HSE_MANAGER', 'dsar_requests'), true);
  assert.equal(mayLoad('HSE_OFFICER', 'dsar_requests'), false, 'the privacy registers are for approvers');
  assert.equal(mayLoad('HSE_OFFICER', 'ffd_assessments'), true);
  assert.equal(mayLoad('SUPERVISOR', 'rca_records'), true);
  assert.equal(mayLoad('WORKER', 'ffd_assessments'), false);
  assert.equal(mayLoad('CLIENT_VIEWER', 'audit_logs'), false);
  assert.equal(mayLoad('SOMETHING_CUSTOM', 'rca_records'), false, 'a role the lists do not know');
  assert.equal(mayLoad(null, 'rca_records'), false);
  assert.equal(mayLoad(undefined, 'data_breaches'), false);
  for (const r of ['WORKER', 'CLIENT_VIEWER', 'SOMETHING_CUSTOM', null, undefined]) assert.equal(mayLoad(r, 'projects'), true, `${r} loads what everyone may read`);
});

test('the two audiences are the lists the rules call isReviewer and isApprover', () => {
  const real = readFileSync(join(process.cwd(), 'firestore.rules'), 'utf8');
  for (const [audience, fn] of [['reviewers', 'isReviewer'], ['approvers', 'isApprover']] as const) {
    const m = new RegExp(`function ${fn}\\(me\\)\\s*\\{ return me\\.role in \\[([^\\]]*)\\]`).exec(real);
    assert.ok(m, `${fn} not found in firestore.rules`);
    const inRules = m![1].split(',').map(s => s.trim().replace(/'/g, '')).filter(Boolean).sort();
    assert.deepEqual([...AUDIENCES[audience]].sort(), inRules, `${audience}: the shared list and ${fn} in firestore.rules differ`);
  }
  assert.deepEqual(Object.keys(NARROWED_READS).sort(), [
    'audit_logs', 'compliance_tracking', 'data_breaches', 'dsar_requests', 'ffd_assessments', 'legal_compliance_items', 'processing_activities', 'rca_records', 'retention_policies',
  ]);
});

test('the loader skips what a role may not read, and one collection that fails does not stop the others', () => {
  const src = readFileSync(join(process.cwd(), 'src/contexts.tsx'), 'utf8');
  const loader = src.slice(src.indexOf('const fetchCol = async'), src.indexOf('await Promise.all(['));
  assert.ok(loader.length > 200, 'the loader was found');
  assert.match(loader, /if \(!mayLoad\(myRole, name\)\) \{ setter\(\[\]\); return; \}/);
  assert.match(loader, /try \{[\s\S]*getDocs\(query\(collection\(db, name\)[\s\S]*\} catch \(e\) \{/);
  assert.match(loader, /console\.error\(`Could not load \$\{name\}:`, e\)/);
});
