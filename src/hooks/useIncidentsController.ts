// Everything the app needs to work with incident reports: the live list, and create / step. The decisions live in
// src/lib/incidents; the Firestore calls in src/services/incidentsService.ts. Used by DataProvider
// (src/contexts.tsx). The person's identity (as the database sees them) comes from the actions controller, which
// reads the users_by_uid pointer once for the whole app.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from '../types';
import type { ActorLike, GateContext, IncidentDoc, StepFields } from '../lib/incidents/engine';
import type { StepId } from '../lib/incidents/model';
import type { NotifyUser } from '../lib/incidents/notify';
import {
  createIncident, performIncidentStep, subscribeIncidents,
  type CreateOutcome, type StepOutcome,
} from '../services/incidentsService';
import type { ActionDoc } from '../lib/actions/engine';

export interface IncidentsToast { success(message: string): void; error(message: string): void }

export interface IncidentsControllerDeps {
  actor: ActorLike | null;
  orgId: string | null;
  projectIds: string[] | null;
  /** True once the identity is known. */
  identityReady: boolean;
  reportList: IncidentDoc[];
  setReportList: React.Dispatch<React.SetStateAction<any[]>>;
  usersList: User[];
  actionItems: ActionDoc[];
  rcaRecords: Array<{ id: string; report_id: string }>;
  toast: IncidentsToast;
}

export interface StepOptions { note?: string; justification?: string; fields?: StepFields }

export interface IncidentsController {
  incidentsReady: boolean;
  /** Creates a numbered report. Resolves with the outcome; the person is also told by a toast. */
  handleCreateIncident: (content: Record<string, unknown>, status?: 'draft' | 'submitted') => Promise<CreateOutcome>;
  handleIncidentStep: (reportId: string, step: StepId, opts?: StepOptions) => Promise<StepOutcome>;
  /** The gate context (linked actions, RCA records) for one report. */
  gateContextFor: (reportId: string) => GateContext;
}

export function useIncidentsController(d: IncidentsControllerDeps): IncidentsController {
  const { actor, orgId, projectIds, identityReady, setReportList, usersList, actionItems, rcaRecords, toast } = d;
  const [ready, setReady] = useState(false);

  // live updates: a report is a shared document several people move along
  useEffect(() => {
    if (!identityReady || !orgId) return;
    setReady(false);
    return subscribeIncidents(
      { orgId, projectIds },
      list => { setReportList(list); setReady(true); },
      () => setReady(true),
    );
  }, [identityReady, orgId, projectIds, setReportList]);

  const orgUsers = useMemo<NotifyUser[]>(
    () => usersList.map(u => ({ id: u.id, org_id: u.org_id, role: u.role, name: u.name, project_ids: u.project_ids, status: u.status })),
    [usersList],
  );

  const gateContextFor = useCallback((reportId: string): GateContext => ({
    linkedActions: (actionItems ?? []).filter(a => !!a.number && a.source?.type === 'incident' && a.source?.id === reportId).map(a => ({ status: a.status })),
    rcaRecords: (rcaRecords ?? []).map(r => ({ id: r.id, report_id: r.report_id })),
  }), [actionItems, rcaRecords]);

  const handleCreateIncident = useCallback(async (content: Record<string, unknown>, status: 'draft' | 'submitted' = 'submitted'): Promise<CreateOutcome> => {
    if (!actor || !orgId) return { ok: false, reason: 'Still checking who you are. Wait a moment and try again.' };
    const r = await createIncident({ actor, orgId, content, status, orgUsers });
    if (r.ok === true) toast.success(`${r.report.number} filed.`); else toast.error(r.reason);
    return r;
  }, [actor, orgId, orgUsers, toast]);

  const handleIncidentStep = useCallback(async (reportId: string, step: StepId, opts: StepOptions = {}): Promise<StepOutcome> => {
    if (!actor) return { ok: false, reason: 'Still checking who you are. Wait a moment and try again.' };
    const r = await performIncidentStep({ reportId, step, actor, ...opts, context: gateContextFor(reportId), orgUsers });
    if (r.ok === false) toast.error(r.reason);
    return r;
  }, [actor, orgUsers, toast, gateContextFor]);

  return { incidentsReady: ready, handleCreateIncident, handleIncidentStep, gateContextFor };
}
