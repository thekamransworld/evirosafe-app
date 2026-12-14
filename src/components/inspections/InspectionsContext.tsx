// What the inspections screens read: the live list (split into numbered and old records), who is signed in, the people, projects
// and templates, and the three calls the screens make. The provider owns the live list, so the subscription exists only while the
// Inspections screen is open. Tests supply a value to InspectionsContext directly.
import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { offlineStorageReady } from '../../firebase';
import { useAppContext, useDataContext } from '../../contexts';
import { useToast } from '../ui/Toast';
import { splitRecords, useInspectionsController, type InspectionsController } from '../../hooks/useInspectionsController';
import type { ActorLike, InspectionDoc } from '../../lib/inspections/engine';
import type { TemplateLite, UserLite } from '../../lib/inspections/ui';

export interface InspectionsValue {
  actor: ActorLike | null;
  /** The first live snapshot has arrived. */
  ready: boolean;
  records: InspectionDoc[];
  legacy: InspectionDoc[];
  upgradedLegacy: number;
  users: UserLite[];
  projects: Array<{ id: string; name?: string }>;
  templates: TemplateLite[];
  language: string;
  create: InspectionsController['handleCreateRecord'];
  step: InspectionsController['handleRecordStep'];
  save: InspectionsController['handleSaveRecord'];
  /** Unsent writes survive a reload on this device. */
  durable: boolean;
}

export const InspectionsContext = createContext<InspectionsValue | null>(null);

export function useInspections(): InspectionsValue {
  const v = useContext(InspectionsContext);
  if (!v) throw new Error('useInspections must be used inside InspectionsProvider');
  return v;
}

export const InspectionsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const data = useDataContext();
  const app = useAppContext();
  const toast = useToast();
  const [list, setList] = useState<InspectionDoc[]>([]);
  const actor: ActorLike | null = data.actionActor ?? null;
  const orgId: string | null = data.actionOrgId ?? null;
  const ctl = useInspectionsController({
    actor, orgId, projectIds: data.actionProjectIds ?? null, identityReady: !!actor && !!orgId,
    inspectionList: list, setInspectionList: setList, usersList: app.usersList ?? [], toast,
  });
  const [durable, setDurable] = useState(false);
  useEffect(() => { void offlineStorageReady.then(setDurable); }, []);
  const { records, legacy, upgradedLegacy } = useMemo(() => splitRecords(list), [list]);
  const value = useMemo<InspectionsValue>(() => ({
    actor, ready: ctl.inspectionsReady, records, legacy, upgradedLegacy,
    users: app.usersList ?? [], projects: data.projects ?? [], templates: (data.checklistTemplates ?? []) as TemplateLite[], language: app.language || 'en',
    create: ctl.handleCreateRecord, step: ctl.handleRecordStep, save: ctl.handleSaveRecord, durable,
  }), [actor, ctl, durable, records, legacy, upgradedLegacy, app.usersList, app.language, data.projects, data.checklistTemplates]);
  return <InspectionsContext.Provider value={value}>{children}</InspectionsContext.Provider>;
};
