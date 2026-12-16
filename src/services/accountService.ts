// Linking a signed-in account to the record that invited it.
//
// The database accepts a claim only for an email address the account has VERIFIED (firestore.rules, userIsAccount): anyone
// can sign up with any address, so an unverified one proves nothing. The order is therefore: create the account, send the
// verification mail, wait until the person has opened the link, then claim. People who signed up before verification
// existed already have a pointer (users_by_uid) and never pass through here.
import { createUserWithEmailAndPassword, sendEmailVerification, updateProfile } from 'firebase/auth';
import { collection, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from 'firebase/firestore';
import { auth, db } from '../firebase';

export interface AccountUser { uid: string; email: string | null; emailVerified: boolean; displayName: string | null }
export type LinkState = 'linked' | 'verify' | 'not-invited' | 'unavailable';
export interface LinkResult { state: LinkState; reason?: string }

const clean = (email: string) => email.trim().toLowerCase();
const why = (e: unknown) => (e as { message?: string })?.message || 'Please try again.';

/** Step 1 of activation: the account and the mail. Nothing is written to the database yet. */
export async function startActivation(rawEmail: string, password: string, name: string): Promise<void> {
  const created = await createUserWithEmailAndPassword(auth, clean(rawEmail), password);
  await updateProfile(created.user, { displayName: name }).catch(() => {});
  // A mail that fails to send is not the end: the next screen offers to send it again.
  await sendEmailVerification(created.user).catch(() => {});
}

export const resendVerification = (user: Parameters<typeof sendEmailVerification>[0]) => sendEmailVerification(user);

/** Claims the invite for a signed-in account whose address is verified. */
export async function claimInvite(user: AccountUser): Promise<LinkResult> {
  if (!user.emailVerified || !user.email) return { state: 'verify' };
  let found;
  try {
    found = await getDocs(query(collection(db, 'users'), where('email', '==', clean(user.email))));
  } catch (e) {
    return { state: 'unavailable', reason: why(e) };
  }
  if (found.empty) return { state: 'not-invited' };
  const record = found.docs[0];
  const data = record.data() as Record<string, any>;
  if (data.status === 'inactive') return { state: 'not-invited', reason: 'This account has been switched off. Ask your administrator.' };
  if (data.auth_uid && data.auth_uid !== user.uid) return { state: 'not-invited', reason: 'This invitation already belongs to another account.' };
  if (!data.org_id) return { state: 'not-invited', reason: 'This invitation names no organisation. Ask your administrator.' };
  try {
    // An invite becomes the account's. An old active record that was never linked only gets its pointer: the database allows nothing more.
    if (!data.auth_uid && data.status !== 'active') {
      const name = user.displayName || data.name;
      await updateDoc(doc(db, 'users', record.id), { status: 'active', auth_uid: user.uid, ...(name ? { name } : {}) });
    }
    await setDoc(doc(db, 'users_by_uid', user.uid), { docId: record.id, org_id: data.org_id, role: data.role ?? null, project_ids: data.project_ids || [] });
  } catch (e) {
    return { state: 'unavailable', reason: why(e) };
  }
  return { state: 'linked' };
}

/**
 * Where a signed-in account stands: linked (it has a pointer, or a record already names it, which the app turns into a
 * pointer), waiting for the address to be verified, or claiming now.
 */
export async function resolveLink(user: AccountUser): Promise<LinkResult> {
  try {
    if ((await getDoc(doc(db, 'users_by_uid', user.uid))).exists()) return { state: 'linked' };
    // Linked, but not seen since pointers began: the record names the account, and reading it needs no verified email.
    if (!(await getDocs(query(collection(db, 'users'), where('auth_uid', '==', user.uid)))).empty) return { state: 'linked' };
  } catch {
    // Offline with nothing saved, or a hiccup: do not lock anybody out of the app on a guess. The rules decide what they can read.
    return { state: 'linked' };
  }
  return user.emailVerified ? claimInvite(user) : { state: 'verify' };
}

/** What the person sees while their account is not linked yet. */
export function gateText(state: LinkState | 'checking', email: string, reason = ''): { title: string; body: string } {
  if (state === 'checking') return { title: 'Checking your account', body: 'One moment.' };
  if (state === 'verify') return { title: 'Verify your email', body: `We sent a link to ${email}. Open it, then come back here and press the button. Check your spam folder if it does not arrive.` };
  if (state === 'not-invited') return { title: 'No invitation for this email', body: reason || `${email} has not been invited to EviroSafe. Ask your administrator to invite it, or start over with the address they used.` };
  return { title: 'Your account could not be set up yet', body: reason ? `${reason} Press try again, or sign out.` : 'Press try again, or sign out.' };
}
