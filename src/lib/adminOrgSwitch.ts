// The platform ADMIN's "Managing" choice: an ADMIN can work inside another organisation. The choice lives in localStorage, next
// to the account and never in it. A choice that points at an organisation which no longer exists must not be honoured: every
// list would come back empty and nothing would say why. This file is the only place that knows the storage key.
export const ADMIN_ORG_KEY = 'adminActiveOrgId';

export type OrgChoiceStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function browserStore(): OrgChoiceStore | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** The organisation the administrator chose, or null when none is remembered. */
export function readAdminOrgId(store: OrgChoiceStore | null = browserStore()): string | null {
  try {
    const v = store ? store.getItem(ADMIN_ORG_KEY) : null;
    return v && v.trim() ? v.trim() : null;
  } catch { return null; }
}

export function rememberAdminOrgId(id: string, store: OrgChoiceStore | null = browserStore()): void {
  try { store?.setItem(ADMIN_ORG_KEY, id); } catch { /* storage refused (private mode, full): the choice just does not stick */ }
}

export function forgetAdminOrgId(store: OrgChoiceStore | null = browserStore()): void {
  try { store?.removeItem(ADMIN_ORG_KEY); } catch { /* nothing to do */ }
}

/** The organisation to work in: the remembered one while it still exists, otherwise the administrator's own; `forget` says the remembered one is stale. */
export function chooseAdminOrg(a: { remembered: string | null; ownOrgId: string | null; knownOrgIds: readonly string[] }): { orgId: string | null; forget: boolean } {
  if (a.remembered && a.knownOrgIds.includes(a.remembered)) return { orgId: a.remembered, forget: false };
  return { orgId: a.ownOrgId, forget: a.remembered !== null };
}

/**
 * The organisation this person's data is loaded for. Only the platform ADMIN may choose another one, and only while it exists:
 * a choice pointing at a deleted organisation is dropped from storage and their own organisation is used. If the check itself
 * fails (offline) the choice is kept rather than guessed gone.
 */
export async function workingOrgId(a: {
  role: string | null;
  ownOrgId: string | null;
  orgExists: (id: string) => Promise<boolean>;
  store?: OrgChoiceStore | null;
}): Promise<string | null> {
  if (a.role !== 'ADMIN') return a.ownOrgId;
  const store = a.store === undefined ? browserStore() : a.store;
  const remembered = readAdminOrgId(store);
  if (!remembered || remembered === a.ownOrgId) return a.ownOrgId;
  let exists = true;
  try { exists = await a.orgExists(remembered); } catch (e) { console.error('Could not check the organisation chosen in the switcher:', e); }
  const choice = chooseAdminOrg({ remembered, ownOrgId: a.ownOrgId, knownOrgIds: exists ? [remembered] : [] });
  if (choice.forget) forgetAdminOrgId(store);
  return choice.orgId;
}
