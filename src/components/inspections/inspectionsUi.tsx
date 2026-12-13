import React from 'react';
import { Badge } from '../ui/Badge';
import { KIND_LABEL, STAGE_LABEL, type Kind, type Stage } from '../../lib/inspections/model';
import { normalizeStage } from '../../lib/inspections/engine';

export { ModalShell, dueText, fmtDate, fmtStamp, personName, safeHref } from '../actions/actionsUi';

const STAGE_COLOR: Record<Stage, 'blue' | 'amber' | 'purple' | 'green' | 'gray'> = {
  scheduled: 'blue', in_progress: 'amber', submitted: 'purple', closed: 'green', cancelled: 'gray',
};
const KIND_COLOR: Record<Kind, 'indigo' | 'blue' | 'gray'> = { inspection: 'indigo', audit: 'blue', quick: 'gray' };
const RISK_COLOR: Record<string, 'green' | 'yellow' | 'amber' | 'red'> = { Low: 'green', Medium: 'yellow', High: 'amber', Critical: 'red' };

/** An old record's Title Case status is shown as it was, in grey: it has no stage in the numbered system. */
export const StageBadge: React.FC<{ status: unknown }> = ({ status }) => {
  const s = normalizeStage(status);
  return <Badge color={s ? STAGE_COLOR[s] : 'gray'} size="sm">{s ? STAGE_LABEL[s] : String(status ?? '').replace(/_/g, ' ') || 'Old record'}</Badge>;
};
export const KindBadge: React.FC<{ kind: Kind }> = ({ kind }) => <Badge color={KIND_COLOR[kind]} size="sm">{KIND_LABEL[kind]}</Badge>;
export const RiskBadge: React.FC<{ risk: string }> = ({ risk }) => <Badge color={RISK_COLOR[risk] ?? 'gray'} size="sm">{risk}</Badge>;
