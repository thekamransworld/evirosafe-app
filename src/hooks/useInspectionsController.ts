// Everything the app needs to work with inspections, audits and quick checks: the live list, and create / step / save.
// The decisions live in src/lib/inspections; the Firestore calls in src/services/inspectionsService.ts. Not wired into
// DataProvider (src/contexts.tsx) until the screens are rebuilt (Phase 2b). The person's identity (as the database sees
// them) comes from the actions controller, which reads the users_by_uid pointer once for the whole app.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from '../types';
import { availableSteps, type ActorLike, type InspectionDoc, type SaveNext, type StepFields, type StepOption } from '../lib/inspections/engine';
import type { StepId } from '../lib/inspections/model';
import type { NotifyUser } from '../lib/inspections/notify';
import {
  createInspection, performInspectionStep, saveInspection, subscribeInspections,
  type CreateOutcome, type SaveOutcome, type StepOutcome,
} from '../services/inspectionsService';

export interface InspectionsToast { success(message: string): void; error(message: string): void }

export interface InspectionsControllerDeps {
  actor: ActorLike | null;
  orgId: string | null;
  projectIds: string[] | null;
  /** True once the identity is known. */
  identityReady: boolean;
  inspectionList: InspectionDoc[];
  setInspectionList: React.Dispatch<React.SetStateAction<any[]>>;
  usersList: User[];
  toast: InspectionsToast;
}

export interface StepOptions { note?: string; justification?: string; fields?: StepFields }

export interface InspectionsController {
  inspectionsReady: boolean;
  /** Creates a numbered record. Resolves with the outcome; the person is also told by a toast. */
  handleCreateRecord: (content: Record<string, unknown>, status?: 'scheduled' | 'in_progress') => Promise<CreateOutcome>;
  handleRecordStep: (id: string, step: StepId, opts?: StepOptions) => Promise<StepOutcome>;
  /** Saves answers and findings. Decided at once from the copy held here; the write is queued and survives going offline. */
  handleSaveRecord: (id: string, next: SaveNext, base?: SaveNext | null) => SaveOutcome;
  /** Every step of the record with whether this person may take it now, and the reason it is blocked. */
  stepsFor: (id: string) => StepOption[];
}

// ─── pure helpers (tested without React) ──────────────────────────────────

/** The people as the engine and the notification planner see them. */
export const orgUsersOf = (usersList: User[]): NotifyUser[] =>
  (usersList ?? []).map(u => ({ id: u.id, org_id: u.org_id, role: u.role, name: u.name, project_ids: u.project_ids, status: u.status }));

/** A record made before the numbered system: it has no number, so the database keeps it read-only. */
export const isLegacyRecord = (r: { number?: unknown }): boolean => !r.number;

/**
 * Splits the collection into the records of the numbered system and the old ones nobody has upgraded yet. An old record
 * that the upgrade has copied (a numbered record names it in legacy_id) is left out: it would show twice.
 */
export function splitRecords(list: InspectionDoc[]): { records: InspectionDoc[]; legacy: InspectionDoc[]; upgradedLegacy: number } {
  const copied = new Set((list ?? []).filter(r => !!r.number && !!r.legacy_id).map(r => r.legacy_id as string));
  const records: InspectionDoc[] = [];
  const legacy: InspectionDoc[] = [];
  let upgradedLegacy = 0;
  for (const r of list ?? []) {
    if (!isLegacyRecord(r)) records.push(r);
    else if (r.id && copied.has(r.id)) upgradedLegacy++;
    else legacy.push(r);
  }
  return { records, legacy, upgradedLegacy };
}

const NOT_READY = 'Still checking who you are. Wait a moment and try again.';

export function useInspectionsController(d: InspectionsControllerDeps): InspectionsController {
  const { actor, orgId, projectIds, identityReady, inspectionList, setInspectionList, usersList, toast } = d;
  const [ready, setReady] = useState(false);

  // live updates: a record is a shared document several people move along
  useEffect(() => {
    if (!identityReady || !orgId) return;
    setReady(false);
    return subscribeInspections(
      { orgId, projectIds },
      list => { setInspectionList(list); setReady(true); },
      () => setReady(true),
    );
  }, [identityReady, orgId, projectIds, setInspectionList]);

  const orgUsers = useMemo(() => orgUsersOf(usersList), [usersList]);

  const handleCreateRecord = useCallback(async (content: Record<string, unknown>, status?: 'scheduled' | 'in_progress'): Promise<CreateOutcome> => {
    if (!actor || !orgId) { toast.error(NOT_READY); return { ok: false, reason: NOT_READY }; }
    const r = await createInspection({ actor, orgId, content, status, orgUsers });
    if (r.ok === true) toast.success(`${r.inspection.number} created.`); else toast.error(r.reason);
    return r;
  }, [actor, orgId, orgUsers, toast]);

  const handleRecordStep = useCallback(async (id: string, step: StepId, opts: StepOptions = {}): Promise<StepOutcome> => {
    if (!actor) { toast.error(NOT_READY); return { ok: false, reason: NOT_READY }; }
    const r = await performInspectionStep({ inspectionId: id, step, actor, ...opts, orgUsers });
    if (r.ok === false) toast.error(r.reason);
    return r;
  }, [actor, orgUsers, toast]);

  const handleSaveRecord = useCallback((id: string, next: SaveNext, base?: SaveNext | null): SaveOutcome => {
    if (!actor) { toast.error(NOT_READY); return { ok: false, reason: NOT_READY }; }
    const rec = (inspectionList ?? []).find(r => r.id === id);
    if (!rec) { const reason = 'This record is not loaded. Refresh and try again.'; toast.error(reason); return { ok: false, reason }; }
    // `base` is what the screen last wrote: the live copy here can be a moment behind it.
    const r = saveInspection({ doc: base ? { ...rec, ...base } : rec, actor, next });
    if (r.ok === false) { toast.error(r.reason); return r; }
    // A queued write the server later refuses (someone cancelled the record meanwhile) must not vanish silently.
    void r.synced.then(ok => { if (!ok) toast.error('The server did not accept a saved answer. Refresh the record to see what is saved.'); });
    return r;
  }, [actor, inspectionList, toast]);

  const stepsFor = useCallback((id: string): StepOption[] => {
    const rec = (inspectionList ?? []).find(r => r.id === id);
    return rec && actor ? availableSteps(rec, actor) : [];
  }, [actor, inspectionList]);

  return { inspectionsReady: ready, handleCreateRecord, handleRecordStep, handleSaveRecord, stepsFor };
}
