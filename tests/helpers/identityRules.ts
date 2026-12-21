// The identity part of the REAL firestore.rules text, read for the interpreter (see tests/identity.rules.sim.test.ts).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rules } from './ptwFixtures';

export const REAL = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
export const IDENTITY = ['users_by_uid', 'users', 'organizations'] as const;

// ─── reading the real text ─────────────────────────────────────────────────

export function bodyAfter(text: string, open: number): { body: string; end: number } {
  let depth = 1;
  let i = open;
  while (i < text.length && depth > 0) { const c = text[i++]; if (c === '{') depth++; else if (c === '}') depth--; }
  return { body: text.slice(open, i - 1), end: i };
}
export function blocksOf(coll: string): Array<{ at: number; wild: string; body: string }> {
  const out: Array<{ at: number; wild: string; body: string }> = [];
  const re = new RegExp(`match /${coll}/\\{(\\w+)\\}\\s*\\{`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(REAL))) out.push({ at: m.index, wild: m[1], body: bodyAfter(REAL, m.index + m[0].length).body });
  return out;
}
export function generatedRanges(): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /\/\/ >>> (\w+):/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(REAL))) {
    const end = REAL.indexOf(`// <<< ${m[1]}`, m.index);
    assert.ok(end > 0, `the generated section ${m[1]} has no end marker`);
    out.push([m.index, end]);
  }
  return out;
}
export function functionText(name: string): string {
  const m = new RegExp(`function ${name}\\([^)]*\\)\\s*\\{`).exec(REAL);
  assert.ok(m, `function ${name} is missing from firestore.rules`);
  return REAL.slice(m.index, bodyAfter(REAL, m.index + m[0].length).end);
}
export function parseMatch(coll: string): { path: string; allows: Array<{ ops: string[]; expr: string }> } {
  const found = blocksOf(coll);
  assert.equal(found.length, 1, `${coll}: expected one match block in firestore.rules, found ${found.length}`);
  const allows: Array<{ ops: string[]; expr: string }> = [];
  for (const stmt of found[0].body.replace(/\/\/[^\n]*/g, '').split(';')) {
    if (!stmt.trim()) continue;
    const m = /^\s*allow\s+([a-z, ]+?)\s*:\s*if\s+([\s\S]+?)\s*$/.exec(stmt);
    assert.ok(m, `${coll}: cannot read the statement "${stmt.trim()}"`);
    const ops: string[] = [];
    for (const o of (m as RegExpExecArray)[1].split(',').map(s => s.trim())) { if (o === 'write') ops.push('create', 'update', 'delete'); else ops.push(o); }
    allows.push({ ops, expr: (m as RegExpExecArray)[2].replace(/\s+/g, ' ') });
  }
  return { path: `/${coll}/{${found[0].wild}}`, allows };
}

// The helpers come from the REAL text, so they cannot drift. The one exception is the exists() guard in isOrgScoped, which the
// interpreter cannot run: it is removed from the real function, and the test fails if that line is not exactly what it expects.
const EXISTS_GUARD = 'exists(/databases/$(database)/documents/users_by_uid/$(request.auth.uid)) &&';
const ORG_SCOPED = (() => {
  const t = functionText('isOrgScoped');
  assert.equal(t.split(EXISTS_GUARD).length, 2, 'isOrgScoped no longer has the exists() guard this test removes');
  return t.replace(EXISTS_GUARD, '');
})();
export const FUNCS = rules.functions + '\n'
  + ['myOrgId', 'myRole', 'isAdmin', 'userOf', 'ptrCopiesUser', 'userIsAccount', 'adminMayTouchPointer', 'selfChangesOnlyProfile', 'selfActivates', 'adminChangesUser', 'orgProfileOnly']
    .map(functionText).join('\n') + '\n' + ORG_SCOPED;
export const MATCHES = IDENTITY.map(parseMatch);
