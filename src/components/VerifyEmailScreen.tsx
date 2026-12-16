// Shown instead of the app while a signed-in account is not linked to a record yet: waiting for the person to open the
// verification link, or (rarely) with nothing to link to. Everybody who signed up before verification existed never sees it.
import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { gateText } from '../services/accountService';

const COOLDOWN_SECONDS = 60;
const btn = 'w-full rounded-lg py-3 text-sm font-semibold';

export const VerifyEmailScreen: React.FC = () => {
  const { currentUser, link, linkReason, recheckLink, resendVerification, discardAccount, logout } = useAuth();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [wait, setWait] = useState(0);
  const email = currentUser?.email ?? '';
  const text = gateText(link, email, linkReason);

  const check = async (quiet = false) => {
    setBusy(true);
    try { await recheckLink(); if (!quiet) setNote('Not verified yet. Open the link in the email first, then press the button again.'); } finally { setBusy(false); }
  };
  const again = async () => {
    setBusy(true);
    try { await resendVerification(); setNote(`Sent again to ${email}.`); setWait(COOLDOWN_SECONDS); }
    catch (e) { setNote((e as { code?: string }).code === 'auth/too-many-requests' ? 'Too many emails for now. Wait a few minutes and try again.' : 'The email could not be sent. Try again in a moment.'); }
    finally { setBusy(false); }
  };

  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait(wait - 1), 1000); return () => clearTimeout(t); }, [wait]);
  // Coming back from the email, the tab gets focus: check at once instead of asking the person to press anything.
  useEffect(() => {
    if (link !== 'verify') return;
    const onFocus = () => { void recheckLink(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [link]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4 text-white" data-testid="verify-screen">
      <div className="w-full max-w-md space-y-4 rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <h1 className="text-xl font-bold" data-testid="gate-title">{text.title}</h1>
        <p className="text-sm text-slate-300" data-testid="gate-body">{text.body}</p>
        {note && <p role="status" className="text-sm text-emerald-400">{note}</p>}
        {link === 'checking' && <Loader2 className="h-6 w-6 animate-spin text-cyan-500" />}
        {link === 'verify' && (
          <>
            <button type="button" className={`${btn} bg-emerald-600 text-white disabled:opacity-60`} disabled={busy} onClick={() => check()} data-testid="gate-continue">I have verified my email</button>
            <button type="button" className={`${btn} border border-slate-700 text-slate-200 disabled:opacity-60`} disabled={busy || wait > 0} onClick={again} data-testid="gate-resend">
              {wait > 0 ? `Send the email again (${wait})` : 'Send the email again'}
            </button>
          </>
        )}
        {link === 'unavailable' && <button type="button" className={`${btn} bg-emerald-600 text-white disabled:opacity-60`} disabled={busy} onClick={() => check(true)} data-testid="gate-retry">Try again</button>}
        <div className="flex justify-between text-xs text-slate-400">
          <button type="button" className="underline" onClick={() => void discardAccount()} data-testid="gate-discard">Wrong address? Start over</button>
          <button type="button" className="underline" onClick={() => void logout()} data-testid="gate-logout">Sign out</button>
        </div>
      </div>
    </div>
  );
};
