import { GO_LIVE } from './model';

/**
 * Whether the numbered inspections system (src/components/inspections, src/services/inspectionsService.ts) is switched on.
 * It follows GO_LIVE in model.ts, the one switch of go-live, so the screens and the database rules cannot disagree
 * (docs/INSPECTIONS_SYSTEM.md, "Go-live order"). `npm run dev:test` (a separate test project: docs/DEV_TEST.md) turns it
 * on there only.
 */
export const INSPECTIONS_V2_ENABLED = GO_LIVE || import.meta.env.MODE === 'devtest';

/** Old screens the numbered system replaces. Once it is on they are not offered, and a stale link to one opens Inspections. */
export const retiredViews = (on: boolean): readonly string[] => (on ? ['audit-inspection'] : []);
export const RETIRED_VIEWS = retiredViews(INSPECTIONS_V2_ENABLED);
