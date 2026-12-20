// Source checks for the modal layer (no browser: these read the text of the source files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const ROOT = process.cwd();
const tsxFiles = (dir: string): string[] => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? tsxFiles(p) : p.endsWith('.tsx') ? [p] : [];
});
const rel = (p: string) => p.slice(ROOT.length + 1).split(sep).join('/');
const read = (r: string) => readFileSync(join(ROOT, r), 'utf8');

/** What marks a full-screen overlay in this code base: a class list, the shared overlay class, or an inline style. */
const MARKS = [/fixed inset-0/g, /className="giq-overlay"/g, /position:\s*'fixed',\s*inset:\s*0/g];
/** Overlays that stay outside a ModalPortal on purpose, each with the reason. */
const SHELL = new Map([
  ['src/components/layout/MobileNav.tsx', "the phone's menu sheet belongs to the app shell, above everything (z-200), and is never inside a page"],
]);
const insidePortal = (text: string, at: number) => {
  const before = text.slice(0, at);
  return (before.match(/<ModalPortal[\s>]/g) ?? []).length - (before.match(/<\/ModalPortal>/g) ?? []).length >= 1;
};

test('every full-screen overlay is drawn through ModalPortal, so no page can trap it', () => {
  const loose: string[] = [];
  for (const file of tsxFiles(join(ROOT, 'src'))) {
    const r = rel(file);
    if (SHELL.has(r)) continue;
    const text = readFileSync(file, 'utf8');
    for (const re of MARKS) for (const m of text.matchAll(re)) {
      const at = m.index!;
      const line = text.slice(text.lastIndexOf('\n', at) + 1, at + m[0].length);
      if (/^\s*(\/\/|\/?\*)/.test(line)) continue; // mentioned in a comment
      if (!insidePortal(text, at)) loose.push(`${r}:${text.slice(0, at).split('\n').length}`);
    }
  }
  assert.deepEqual(loose, [], `wrap these in <ModalPortal> (import it from components/ModalPortal): ${loose.join(', ')}`);
});

test('the list of shell overlays has no stale entry', () => {
  for (const r of SHELL.keys()) {
    assert.ok(existsSync(join(ROOT, r)), `${r} is gone: take it off the list`);
    assert.ok(MARKS.some(re => new RegExp(re.source).test(read(r))), `${r} has no overlay any more: take it off the list`);
  }
});

test('every file that uses ModalPortal imports it from the one shared file', () => {
  for (const file of tsxFiles(join(ROOT, 'src'))) {
    const r = rel(file);
    if (r === 'src/components/ModalPortal.tsx') continue;
    const text = readFileSync(file, 'utf8');
    if (!/<ModalPortal[\s>]/.test(text)) continue;
    assert.match(text, /import \{ ModalPortal \} from ['"](\.\.?\/)+(components\/)?ModalPortal['"];/, `${r} must import { ModalPortal } from components/ModalPortal`);
  }
});

test('the old conduct modal: the header and the footer stay put, only the middle scrolls', () => {
  const src = read('src/components/InspectionConductModal.tsx');
  const classes = (re: RegExp, what: string) => { const m = src.match(re); assert.ok(m, `${what} with a class list`); return m![1].split(/\s+/); };
  for (const bar of ['header', 'footer']) {
    const c = classes(new RegExp(`<${bar}\\s+className="([^"]*)"`), `a <${bar}>`);
    assert.ok(c.includes('shrink-0'), `${bar} is never squeezed`);
    assert.ok(!c.includes('sticky'), `${bar} sits outside the scrolling part, so it needs no sticky`);
  }
  const main = classes(/<main\s+className="([^"]*)"/, 'the <main>');
  for (const t of ['flex-1', 'min-h-0', 'overflow-y-auto']) assert.ok(main.includes(t), `the middle has ${t}`);
  const card = classes(/<div className="([^"]*max-w-5xl[^"]*)"/, 'the dialog card');
  for (const t of ['flex', 'flex-col', 'max-h-full']) assert.ok(card.includes(t), `the card has ${t}`);
  const dark = classes(/<div className="(fixed inset-0[^"]*)"/, 'the dark area');
  assert.ok(!dark.includes('overflow-y-auto'), 'the dark area does not scroll: the middle does');
});

test('the layers stack as documented: the phone bottom bar, then the modal layer, then the toasts', () => {
  const z = (r: string, re: RegExp) => { const m = read(r).match(re); assert.ok(m, `${r}: no z-index found`); return Number(m![1]); };
  const bar = z('src/components/layout/MobileNav.tsx', /bottom: 0, left: 0, right: 0, zIndex: (\d+)/);
  const layer = z('src/components/ModalPortal.tsx', /className="relative z-\[(\d+)\]"/);
  const toast = z('src/components/ui/Toast.tsx', /fixed top-5 right-5 z-\[(\d+)\]/);
  assert.ok(bar < layer, `the phone's bottom bar (z-${bar}) must be under the modal layer (z-${layer}), or it covers the bottom of every dialog`);
  assert.ok(layer < toast, `toasts (z-${toast}) must be above the modal layer (z-${layer}), or an error shown over a dialog is hidden`);
});
