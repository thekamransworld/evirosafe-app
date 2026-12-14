import React, { useRef } from 'react';
import { Badge } from '../ui/Badge';
import { useNow } from '../ptw/useNow';
import { ymd } from '../../lib/actions/overdue';
import { LEGACY_MESSAGE, isOverdue, normalizeStage, scoreInspection } from '../../lib/inspections/engine';
import { ANSWER_LABEL, CONDUCTORS, STAGE_HELP, kindOf, type AnswerValue, type Role } from '../../lib/inspections/model';
import { ConductPanel } from './ConductPanel';
import { scoreText } from '../../lib/inspections/ui';
import { KindBadge, ModalShell, RiskBadge, StageBadge, dueText, fmtDate, personName, safeHref } from './inspectionsUi';
import { useInspections } from './InspectionsContext';
import { InspectionHistory } from './InspectionHistory';
import { InspectionStepBar } from './InspectionStepBar';

const ANSWER_COLOR: Record<string, 'green' | 'amber' | 'red' | 'gray'> = { pass: 'green', partial: 'amber', fail: 'red', na: 'gray' };

/** One record: what it is, where it stands, what is stopping each next step, its checklist, findings and history. */
export const InspectionDetailModal: React.FC<{ id: string; onClose: () => void }> = ({ id, onClose }) => {
  const { actor, records, legacy, users, projects, step } = useInspections();
  const today = ymd(useNow(60_000));
  const guard = useRef<(() => string) | null>(null);
  const record = [...records, ...legacy].find(r => r.id === id);
  if (!record) {
    return <ModalShell title="Record" onClose={onClose} testid="detail-modal"><p className="text-sm text-gray-600 dark:text-gray-400">This record is not available any more.</p></ModalShell>;
  }

  const kind = kindOf(record);
  const stage = normalizeStage(record.status);
  const items = record.items ?? [];
  const answers = record.answers ?? {};
  const findings = record.findings ?? [];
  const score = scoreInspection(items, answers);
  const todo = stage === 'scheduled' || stage === 'in_progress';
  const percent = scoreText(record);
  const projectName = projects.find(p => p.id === record.project_id)?.name;
  const due = todo && record.due_date ? dueText(record.due_date, today) : null;
  const upgraded = record.legacy_id ? `Moved from the old system (record ${record.legacy_id}${(record as { legacy_status?: string }).legacy_status ? `, status "${(record as { legacy_status?: string }).legacy_status}"` : ''}).` : '';

  const conducting = !!actor && !!record.number && stage === 'in_progress' && actor.id === record.conductor_id && CONDUCTORS[kind].includes(actor.role as Role);
  // A step is taken on the server's copy, so anything still on this screen is written first.
  const onStep: typeof step = async (...args) => {
    const wait = guard.current?.();
    return wait ? { ok: false, reason: wait } : step(...args);
  };
  const steps = actor && record.number ? (
    <section aria-label="Next steps">
      <h4 className="text-sm font-bold text-gray-900 dark:text-white mb-2">Next steps</h4>
      <InspectionStepBar record={record} actor={actor} users={users} onStep={onStep} />
    </section>
  ) : null;

  return (
    <ModalShell title={record.number || 'Older record'} onClose={onClose} testid="detail-modal" wide>
      <div className="space-y-5">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <KindBadge kind={kind} />
            <StageBadge status={record.status} />
            {isOverdue(record, today) && <Badge color="red" size="sm">Overdue</Badge>}
          </div>
          <h3 className="mt-2 text-lg font-bold text-gray-900 dark:text-white">{record.title || 'Untitled'}</h3>
          {stage && <p className="text-sm text-gray-600 dark:text-gray-400">{STAGE_HELP[stage]}</p>}
        </div>

        {!record.number && <p role="note" className="rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/20 p-3 text-sm text-amber-900 dark:text-amber-200" data-testid="legacy-banner">{LEGACY_MESSAGE}</p>}
        {upgraded && <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="upgraded-from">{upgraded}</p>}

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm" data-testid="facts">
          {projectName && <><dt className="text-gray-500 dark:text-gray-400">Project</dt><dd className="text-gray-900 dark:text-white">{projectName}</dd></>}
          {record.location?.text && <><dt className="text-gray-500 dark:text-gray-400">Where</dt><dd className="text-gray-900 dark:text-white">{record.location.text}</dd></>}
          {record.conductor_id && <><dt className="text-gray-500 dark:text-gray-400">Conducted by</dt><dd className="text-gray-900 dark:text-white">{personName(users, record.conductor_id)}</dd></>}
          {record.creator_id && record.creator_id !== record.conductor_id && <><dt className="text-gray-500 dark:text-gray-400">Planned by</dt><dd className="text-gray-900 dark:text-white">{personName(users, record.creator_id)}</dd></>}
          {record.due_date && <><dt className="text-gray-500 dark:text-gray-400">Due</dt><dd className={due?.overdue ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-gray-900 dark:text-white'}>{fmtDate(record.due_date)}{due ? ` · ${due.text}` : ''}</dd></>}
          {record.scope && <><dt className="text-gray-500 dark:text-gray-400">Scope</dt><dd className="text-gray-900 dark:text-white">{record.scope}</dd></>}
        </dl>

        {!conducting && record.number && items.length > 0 && (
          <div className="rounded-xl bg-gray-50 dark:bg-white/5 p-3 text-sm" data-testid="progress">
            {todo
              ? <p className="text-gray-800 dark:text-gray-200">Answered {score.items - score.unanswered} of {score.items} items.</p>
              : <p className="text-gray-800 dark:text-gray-200">Score <strong data-testid="score">{percent}</strong>{typeof score.percent !== 'number' ? ' · not every item was answered, or all were not applicable' : ''}</p>}
            <p className="mt-0.5 text-xs text-gray-600 dark:text-gray-400">Passed {score.passed} · Partial {score.partial} · Failed {score.failed} · Not applicable {score.na}{score.unanswered ? ` · Not answered ${score.unanswered}` : ''}</p>
          </div>
        )}

        {conducting ? <ConductPanel key={record.id} record={record} guard={guard} /> : null}
        {steps}

        {!conducting && items.length > 0 && (
          <section aria-label="Checklist">
            <h4 className="text-sm font-bold text-gray-900 dark:text-white mb-2">Checklist ({items.length})</h4>
            <ul className="divide-y divide-gray-100 dark:divide-white/10" data-testid="items">
              {items.map(it => {
                const a = answers[it.id];
                return (
                  <li key={it.id} className="py-2 flex items-start justify-between gap-3 text-sm">
                    <div className="min-w-0">
                      {it.section && <p className="text-[11px] uppercase tracking-wide text-gray-400">{it.section}</p>}
                      <p className="text-gray-900 dark:text-white">{it.text}</p>
                      {a?.note && <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">{a.note}</p>}
                    </div>
                    {a?.value ? <Badge color={ANSWER_COLOR[a.value] ?? 'gray'} size="sm">{ANSWER_LABEL[a.value as AnswerValue] ?? a.value}</Badge> : <span className="text-xs text-gray-400 shrink-0">Not answered</span>}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {!conducting && findings.length > 0 && (
          <section aria-label="Findings">
            <h4 className="text-sm font-bold text-gray-900 dark:text-white mb-2">Findings ({findings.length})</h4>
            <ul className="space-y-2" data-testid="findings">
              {findings.map(f => (
                <li key={f.id} className="rounded-xl border border-gray-200 dark:border-dark-border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <RiskBadge risk={String(f.risk)} />
                    {f.action_ref ? <Badge color="green" size="sm">{f.action_ref}</Badge> : stage === 'in_progress' ? <span className="text-xs text-gray-500">Becomes an action when submitted</span> : null}
                  </div>
                  <p className="mt-1 text-gray-900 dark:text-white">{f.description}</p>
                  <p className="text-xs text-gray-600 dark:text-gray-400">Owner: {personName(users, f.owner_id)}{f.due_date ? ` · due ${fmtDate(f.due_date)}` : ''}</p>
                  {(f.evidence ?? []).length > 0 && (
                    <p className="mt-1 text-xs flex flex-wrap gap-x-3">
                      {(f.evidence ?? []).map((e, i) => { const href = safeHref(e.url); return href ? <a key={i} href={href} target="_blank" rel="noopener noreferrer" className="underline text-emerald-700 dark:text-emerald-400">Photo {i + 1}</a> : null; })}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-label="History">
          <h4 className="text-sm font-bold text-gray-900 dark:text-white mb-2">History</h4>
          <InspectionHistory record={record} users={users} />
        </section>
      </div>
    </ModalShell>
  );
};
