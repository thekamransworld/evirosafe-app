import { GO_LIVE } from './model';

/**
 * Whether the numbered inspections system (src/components/inspections, src/services/inspectionsService.ts) is switched on.
 * It follows GO_LIVE in model.ts, the one switch of go-live, so the screens and the database rules cannot disagree
 * (docs/INSPECTIONS_SYSTEM.md, "Go-live order"). `npm run dev:test` (a separate test project: docs/DEV_TEST.md) turns it
 * on there only.
 */
export const INSPECTIONS_V2_ENABLED = GO_LIVE || import.meta.env.MODE === 'devtest';
