// ModalPortal without a document (the string renderer the screen tests use): the modal is drawn where it sits.
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ModalPortal } from '../src/components/ModalPortal';
import { ModalShell } from '../src/components/actions/actionsUi';

test('no document: the children are drawn in place, so a screen rendered to a string still shows its dialogs', () => {
  assert.equal(typeof (globalThis as any).document, 'undefined');
  const html = renderToStaticMarkup(<section id="page"><ModalPortal><p id="inside">hello</p></ModalPortal></section>);
  assert.equal(html, '<section id="page"><p id="inside">hello</p></section>');
});

test('ModalShell still renders its dialog in a string render', () => {
  const html = renderToStaticMarkup(<ModalShell title="Close the record" onClose={() => {}} testid="shell">the body</ModalShell>);
  assert.match(html, /role="dialog"/);
  assert.match(html, /data-testid="shell"/);
  assert.match(html, />the body</);
});
