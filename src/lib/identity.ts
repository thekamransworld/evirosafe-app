// Who may give a role, as the database enforces it (firestore.rules: the users and users_by_uid blocks). The screens use
// these so they never offer what the database would refuse; tests/identity.rules.sim.test.ts proves the two agree.
import { OVERRIDERS, hasRole } from './shared/roles';

/** The role that works across every organisation: only a person who has it may give it, take it away, or change or remove its holder's record. */
export const PLATFORM_ROLE = 'ADMIN';

/**
 * May someone with `actorRole` invite a person into `targetRole`, change a record to or from it, or remove such a record?
 * Administrators only (the roles isAdmin() names in the rules: ADMIN and ORG_ADMIN), and the platform role only by a platform ADMIN.
 */
export function canGrantRole(actorRole: string | null | undefined, targetRole: string): boolean {
  if (!hasRole(OVERRIDERS, actorRole)) return false;
  return targetRole !== PLATFORM_ROLE || actorRole === PLATFORM_ROLE;
}

/** The same rule read the other way: may this person change or remove the record of someone who has `targetRole`? */
export const canManageUserRecord = canGrantRole;

/**
 * May someone with `role` create or remove an organisation? The platform ADMIN only (firestore.rules, the organizations block): an
 * organisation's own administrator runs one, and may change its profile, but does not make or remove it.
 */
export function canCreateOrganization(role: string | null | undefined): boolean {
  return role === PLATFORM_ROLE;
}
