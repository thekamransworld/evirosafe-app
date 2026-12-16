import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { auth } from '../firebase';
import {
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  User as FirebaseUser,
  sendPasswordResetEmail
} from 'firebase/auth';
import { LinkState, resendVerification as sendAgain, resolveLink, startActivation } from '../services/accountService';

interface AuthContextType {
  currentUser: FirebaseUser | null;
  loading: boolean;
  /** Activating an invite: creates the account and sends the verification mail. Linking happens after the link is opened. */
  signup: (email: string, pass: string, name: string) => Promise<void>;
  login: (email: string, pass: string) => Promise<void>;
  logout: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
  /** 'linked' for everybody who has a pointer; anything else shows the verify screen instead of the app. */
  link: LinkState | 'checking';
  linkReason: string;
  /** Re-reads the account (did they open the link?) and claims the invite if so. */
  recheckLink: () => Promise<void>;
  resendVerification: () => Promise<void>;
  /** Wrong address: removes the unlinked account and signs out. */
  discardAccount: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = (): AuthContextType => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
};

const toAccount = (u: FirebaseUser) => ({ uid: u.uid, email: u.email, emailVerified: u.emailVerified, displayName: u.displayName });
/** The check must never keep the app waiting on a bad connection. */
const within = <T,>(p: Promise<T>, ms: number, fallback: T) => Promise.race([p, new Promise<T>(r => setTimeout(() => r(fallback), ms))]);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [currentUser, setCurrentUser] = useState<FirebaseUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [link, setLink] = useState<LinkState | 'checking'>('checking');
  const [linkReason, setLinkReason] = useState('');

  const check = async (user: FirebaseUser | null): Promise<LinkState | 'checking'> => {
    if (!user) { setLink('checking'); setLinkReason(''); return 'checking'; }
    const r = await within(resolveLink(toAccount(user)), 6000, { state: 'linked' as LinkState });
    setLink(r.state);
    setLinkReason(r.reason ?? '');
    return r.state;
  };

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        await user.reload().catch(() => {});
      }
      await check(auth.currentUser);
      setCurrentUser(auth.currentUser);
      setLoading(false);
    });

    return unsubscribe;
  }, []);

  async function signup(email: string, pass: string, name: string) {
    await startActivation(email, pass, name);
  }

  async function login(email: string, pass: string) {
    await signInWithEmailAndPassword(auth, email, pass);
  }

  async function logout() {
    await signOut(auth);
  }

  async function resetPassword(email: string) {
    await sendPasswordResetEmail(auth, email);
  }

  async function recheckLink() {
    const user = auth.currentUser;
    if (!user) return;
    const before = link;
    await user.reload().catch(() => {});
    await user.getIdToken(true).catch(() => {});
    const now = await check(auth.currentUser);
    // The data providers resolved who this is before the account was linked; a fresh start is the simplest way to redo it.
    if (before !== 'linked' && now === 'linked') window.location.reload();
  }

  async function resendVerification() {
    if (auth.currentUser) await sendAgain(auth.currentUser);
  }

  async function discardAccount() {
    await auth.currentUser?.delete().catch(() => {});
    await signOut(auth).catch(() => {});
  }

  const value: AuthContextType = {
    currentUser,
    loading,
    signup,
    login,
    logout,
    resetPassword,
    link,
    linkReason,
    recheckLink,
    resendVerification,
    discardAccount,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
