/**
 * The numbered inspections system (src/components/inspections, src/services/inspectionsService.ts) is built and tested but
 * DARK: while this is false the app shows the old Inspections screen and nothing of the new system runs. It is switched on at
 * go-live, together with the rules (docs/INSPECTIONS_SYSTEM.md, "Go-live order"). Turning it on without the rules makes every
 * save fail, because the counters for the three kinds are not in the deployed rules yet.
 */
export const INSPECTIONS_V2_ENABLED = false;
