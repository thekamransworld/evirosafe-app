// Stands in for firebase/auth in tests (reauth.ts, the account service).
export class EmailAuthProvider { static credential(email: string, password: string) { return { email, password }; } }
export async function reauthenticateWithCredential(_user: unknown, cred: { password: string }) {
  if (cred.password !== 'right-password') throw Object.assign(new Error('wrong'), { code: 'auth/wrong-password' });
}
/** What the account service asked the sign-in system to do, in order. */
export const authCalls: string[] = [];
export async function createUserWithEmailAndPassword(_auth: unknown, email: string, _password: string) {
  authCalls.push(`create:${email}`);
  return { user: { uid: 'uid-new', email, emailVerified: false } };
}
export async function updateProfile(_user: unknown, p: { displayName?: string }) { authCalls.push(`name:${p.displayName}`); }
export async function sendEmailVerification(_user: unknown) { authCalls.push('mail'); }
// Present so modules that import them can be bundled; the tests never call them.
export const signInWithEmailAndPassword = async () => { throw new Error('not in tests'); };
export const signOut = async () => {};
export const onAuthStateChanged = () => () => {};
export const sendPasswordResetEmail = async () => {};
export type User = unknown;
