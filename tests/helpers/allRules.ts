// Every generated rules section (COMMON helpers, PTW, ACTIONS) built from the real models: what the rules
// simulator and the service tests judge writes against.
// @ts-ignore (plain .mjs, no types)
import { buildAllRules } from '../../scripts/rules-lib.mjs';
import * as ptw from '../../src/lib/ptw/model';
import * as actions from '../../src/lib/actions/model';
import * as incidents from '../../src/lib/incidents/model';
import * as inspections from '../../src/lib/inspections/model';
import * as roles from '../../src/lib/shared/roles';
import * as notifications from '../../src/lib/shared/notifications';

/** The models the generator is given: tests change `inspections` (GO_LIVE) to rehearse go-live without touching the real switch. */
export const MODELS = { shared: { roles, notifications }, ptw, actions, incidents, inspections };
export const allRules = buildAllRules(MODELS) as {
  blocks: Array<{ key: string; functions: string; matches: any[]; text: string }>;
  functions: string;
  matches: any[];
};
