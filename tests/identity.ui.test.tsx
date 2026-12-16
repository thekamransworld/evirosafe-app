// The screen shown while an account is not linked yet. First render only (no taps), as in the other screen tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthContext } from '../src/contexts/AuthContext';
import { VerifyEmailScreen } from '../src/components/VerifyEmailScreen';

const nothing = async () => {};
function screen(link: string, linkReason = ''): string {
  const value: any = { currentUser: { email: 'invited@example.test' }, loading: false, signup: nothing, login: nothing, logout: nothing, resetPassword: nothing, link, linkReason, recheckLink: nothing, resendVerification: nothing, discardAccount: nothing };
  return renderToStaticMarkup(<AuthContext.Provider value={value}><VerifyEmailScreen /></AuthContext.Provider>);
}
const has = (html: string, id: string) => html.includes(`data-testid="${id}"`);

test('waiting for the link: the address, a button to continue and one to send again', () => {
  const html = screen('verify');
  assert.match(html, /invited@example\.test/);
  assert.ok(has(html, 'gate-continue') && has(html, 'gate-resend') && has(html, 'gate-discard') && has(html, 'gate-logout'));
  assert.ok(!has(html, 'gate-retry'));
});

test('no invitation: no continue button, a way to start over and to sign out', () => {
  const html = screen('not-invited');
  assert.match(html, /has not been invited/);
  assert.ok(!has(html, 'gate-continue') && !has(html, 'gate-resend') && has(html, 'gate-discard') && has(html, 'gate-logout'));
});

test('could not finish: the reason and try again; while checking: neither button', () => {
  const failed = screen('unavailable', 'Network down.');
  assert.match(failed, /Network down\./);
  assert.ok(has(failed, 'gate-retry') && !has(failed, 'gate-continue'));
  const checking = screen('checking');
  assert.ok(!has(checking, 'gate-retry') && !has(checking, 'gate-continue'));
});
