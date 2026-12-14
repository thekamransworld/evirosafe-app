/**
 * The numbered inspections system (src/components/inspections, src/services/inspectionsService.ts) is DARK in the live app:
 * the old Inspections screen is shown and nothing of the new system runs. It is switched on at go-live, together with the
 * rules and the move of old records (docs/INSPECTIONS_SYSTEM.md, "Go-live order"): change `false` below to `true`.
 * `npm run dev:test` turns it on against a separate test project only (docs/DEV_TEST.md).
 */
export const INSPECTIONS_V2_ENABLED = false || import.meta.env.MODE === 'devtest';
