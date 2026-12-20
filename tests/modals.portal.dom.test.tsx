// A modal drawn under <body>, out of reach of the page that opened it. A simulated page: mounting and events are real,
// layout is NOT (whether the dark area now covers the sidebar has to be looked at in a browser).
import { page } from './helpers/domSetup';
import * as React from 'react';
import * as TestUtils from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ModalShell } from '../src/components/actions/actionsUi';

const act: (f: () => unknown) => Promise<void> = (React as any).act ?? (TestUtils as any).act;
after(() => { page.close(); });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function mount(node: React.ReactElement) {
  const host = document.createElement('div');
  host.id = 'host';
  document.body.appendChild(host);
  const root = createRoot(host);
  closers.push(async () => { await act(async () => { root.unmount(); }); host.remove(); });
  await act(async () => { root.render(node); });
  return { host, rerender: (n: React.ReactElement) => act(async () => { root.render(n); }) };
}
const dialogs = () => Array.from(document.querySelectorAll('[role="dialog"]')) as HTMLElement[];
const fire = (el: EventTarget, event: Event) => act(async () => { el.dispatchEvent(event); });
// A page of the kind that used to trap its modals: a transform or a filter makes `fixed` mean "inside this page".
const trapped = (inner: React.ReactNode) => <div id="page" style={{ transform: 'translateY(0px)', filter: 'blur(0px)' }}>{inner}</div>;

test('the dialog is drawn under <body>, in the modal layer, not inside the page that opened it', async () => {
  const { host } = await mount(trapped(<ModalShell title="Edit" onClose={() => {}} testid="dlg">hello</ModalShell>));
  const [dlg] = dialogs();
  assert.ok(dlg, 'the dialog exists');
  assert.equal(host.contains(dlg), false, 'not inside the page, and so not inside its transform');
  const layer = dlg.closest('[data-modal-layer]') as HTMLElement | null;
  assert.ok(layer, 'inside the modal layer');
  assert.equal(layer!.parentElement, document.body);
  assert.match(layer!.className, /z-\[110\]/);
});

test('closing: the dark area, Escape and the close button ask to close; a press inside the dialog does not', async () => {
  let closed = 0;
  await mount(trapped(<ModalShell title="Edit" onClose={() => { closed++; }}><button id="inner">x</button></ModalShell>));
  const dlg = dialogs()[0];
  await fire(dlg.querySelector('#inner')!, new page.MouseEvent('mousedown', { bubbles: true }));
  assert.equal(closed, 0, 'a press inside keeps it open');
  await fire(dlg.parentElement!, new page.MouseEvent('mousedown', { bubbles: true }));
  assert.equal(closed, 1, 'the dark area');
  await fire(document, new page.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(closed, 2, 'Escape');
  await fire(dlg.querySelector('button[aria-label="Close"]')!, new page.MouseEvent('click', { bubbles: true }));
  assert.equal(closed, 3, 'the close button');
});

test('events still travel the React tree through the portal, so a handler in the page keeps working', async () => {
  let seen = 0;
  await mount(<div id="page" onClick={() => { seen++; }}><ModalShell title="x" onClose={() => {}}><button id="tap">tap</button></ModalShell></div>);
  await fire(document.getElementById('tap')!, new page.MouseEvent('click', { bubbles: true }));
  assert.equal(seen, 1);
});

test('a dialog opened from another dialog comes later in <body>, so it is drawn on top', async () => {
  const both = (second: boolean) => trapped(<>
    <ModalShell title="First" onClose={() => {}} testid="a">a</ModalShell>
    {second && <ModalShell title="Second" onClose={() => {}} testid="b">b</ModalShell>}
  </>);
  const m = await mount(both(false));
  await m.rerender(both(true));
  assert.deepEqual(dialogs().map(d => d.getAttribute('data-testid')), ['a', 'b']);
});

test('closing removes the dialog and its layer from <body>', async () => {
  const m = await mount(trapped(<ModalShell title="Edit" onClose={() => {}}>x</ModalShell>));
  assert.equal(dialogs().length, 1);
  await m.rerender(trapped(null));
  assert.equal(dialogs().length, 0);
  assert.equal(document.querySelectorAll('[data-modal-layer]').length, 0);
});
