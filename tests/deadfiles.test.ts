// The removal of files nothing imports: how the import check works, that nothing imports the dead files, and that they are gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { DEAD, importersOf } from '../scripts/remove-dead-files-lib.mjs';

const f = (path: string, text: string) => ({ path, text });

test('importersOf: every way a file can be imported, and nothing that merely looks similar', () => {
  const files = [
    f('src/a.ts', "import { x } from './dead';"),
    f('src/b.tsx', "import dead from '../src/dead.ts';"),
    f('src/c.ts', "export * from './dead';"),
    f('src/d.ts', "const m = await import('./dead');"),
    f('src/e.ts', "import './dead';"),
    f('src/sub/f.ts', "import {\n  y,\n} from '../dead';"),
    f('scripts/g.mjs', "import { z } from '../src/dead.ts';"),
    f('src/h.ts', "const r = require('./dead');"),
    f('src/other.ts', "import { x } from './deadline';"),
    f('src/pkg.ts', "import x from 'dead';"),
    f('src/dead.ts', "import { q } from './dead';"),
    f('src/lib/user.ts', "import { w } from '../dead';"),
  ];
  assert.deepEqual(importersOf(files, 'src/dead.ts').sort(), ['scripts/g.mjs', 'src/a.ts', 'src/b.tsx', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/h.ts', 'src/lib/user.ts', 'src/sub/f.ts']);
  assert.deepEqual(importersOf([f('src/a.ts', "import { x } from './lib/thing';")], 'src/lib/thing/index.ts'), ['src/a.ts'], 'a folder import reaches its index file');
  assert.deepEqual(importersOf([f('src/a.ts', "import { x } from './thing';")], 'src/other/thing.ts'), [], 'the same name in another folder is another file');
});

const ROOT = process.cwd();
const real: Array<{ path: string; text: string }> = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name)) real.push({ path: relative(ROOT, p).split(sep).join('/'), text: readFileSync(p, 'utf8') });
  }
};
for (const d of ['src', 'tests', 'scripts']) walk(join(ROOT, d));

test('no file of the project imports a dead file', () => {
  for (const d of DEAD) assert.deepEqual(importersOf(real, d).filter(u => !DEAD.includes(u)), [], `${d} is still imported`);
});

test('the dead files are gone (if this fails: node scripts/remove-dead-files.mjs, then git add src)', () => {
  assert.deepEqual(DEAD.filter(d => existsSync(join(ROOT, d))), []);
});
