import React from 'react';
import { Badge } from '../ui/Badge';
import { STEPS, type StepId } from '../../lib/inspections/model';
import type { InspectionDoc } from '../../lib/inspections/engine';
import { personName, type PersonLike } from '../actions/actionsUi';

const LABELS: Record<string, string> = { create: 'Created', migrate: 'Moved from the old system' };
const when = (iso: unknown): string => {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
};

/** The record's history, from the log the database keeps append-only. Newest first. */
export const InspectionHistory: React.FC<{ record: InspectionDoc; users: PersonLike[] }> = ({ record, users }) => {
  const log = record.history ?? [];
  if (log.length === 0) return <p className="text-sm text-gray-500 dark:text-gray-400">No activity recorded yet.</p>;
  return (
    <ol className="space-y-3" data-testid="history">
      {[...log].reverse().map((h, i) => (
        <li key={i} className="text-sm border-l-2 border-gray-200 dark:border-dark-border pl-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-gray-900 dark:text-white">{LABELS[h.action] ?? STEPS[h.action as StepId]?.label ?? h.action}</span>
            {h.override && <Badge color="amber" size="sm">Override</Badge>}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">{h.user_name || personName(users, h.user_id)}{h.role ? ` · ${h.role}` : ''}{when(h.timestamp) ? ` · ${when(h.timestamp)}` : ''}</p>
          {h.note && <p className="mt-1 text-gray-700 dark:text-gray-300 whitespace-pre-wrap">{h.note}</p>}
          {h.override && h.justification && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Justification: {h.justification}</p>}
        </li>
      ))}
    </ol>
  );
};
