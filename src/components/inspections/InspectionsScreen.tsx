import React, { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { Badge } from '../ui/Badge';
import { useNow } from '../ptw/useNow';
import { ymd } from '../../lib/actions/overdue';
import { LEGACY_MESSAGE, canCreate, isOverdue, normalizeStage } from '../../lib/inspections/engine';
import { KIND_LABEL, KINDS, kindOf } from '../../lib/inspections/model';
import { NO_FILTERS, TABS, creatableKinds, filterRecords, scoreText, sortRecords, summarize, type Filters, type Tab } from '../../lib/inspections/ui';
import { KindBadge, StageBadge, dueText, personName } from './inspectionsUi';
import { useInspections } from './InspectionsContext';
import { InspectionCreateModal } from './InspectionCreateModal';
import { InspectionDetailModal } from './InspectionDetailModal';

/** The list of inspections, audits and quick checks: what is waiting for me, what is overdue, what needs review. */
export const InspectionsScreen: React.FC = () => {
  const { actor, ready, records, legacy, upgradedLegacy, users, projects } = useInspections();
  const today = ymd(useNow(60_000));
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const nameOf = (id?: string) => personName(users, id);
  const projectName = (id?: string) => projects.find(p => p.id === id)?.name ?? '';
  const kinds = creatableKinds(actor, canCreate);
  const summary = useMemo(() => summarize(records, actor, today), [records, actor, today]);
  const shown = useMemo(
    () => sortRecords(filterRecords(records, filters, actor, today, (id?: string) => personName(users, id)), today),
    [records, filters, actor, today, users],
  );
  const set = (patch: Partial<Filters>) => setFilters(f => ({ ...f, ...patch }));
  const counts: Record<Tab, number> = { me: summary.me, todo: summary.todo, review: summary.review, done: summary.done, all: records.length };
  const anyFilter = filters.kind !== 'all' || filters.project !== 'all' || filters.q.trim() !== '' || filters.overdueOnly;

  const chip = (testid: string, label: string, n: number, onClick: () => void, hot = false) => (
    <button type="button" data-testid={testid} onClick={onClick}
      className={`rounded-xl border px-3 py-2 text-left min-h-[44px] ${hot && n > 0 ? 'border-red-300 bg-red-50 dark:border-red-500/30 dark:bg-red-500/10' : 'border-gray-200 dark:border-dark-border bg-white dark:bg-dark-card'}`}>
      <span className={`block text-xl font-bold ${hot && n > 0 ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-white'}`}>{n}</span>
      <span className="block text-xs text-gray-600 dark:text-gray-400">{label}</span>
    </button>
  );

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-4" data-testid="inspections-screen">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 dark:text-white">Inspections</h1>
          <p className="text-sm text-gray-600 dark:text-gray-400">Inspections, audits and quick checks, each with a number and a record of who did what.</p>
        </div>
        {kinds.length > 0 && (
          <button type="button" data-testid="new-record" onClick={() => setCreating(true)} className="giq-btn-primary inline-flex items-center gap-1.5 min-h-[44px] shrink-0">
            <Plus className="w-4 h-4" aria-hidden /> New
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" data-testid="summary">
        {chip('summary-me', 'Awaiting me', summary.me, () => set({ tab: 'me', overdueOnly: false }))}
        {chip('summary-todo', 'To do', summary.todo, () => set({ tab: 'todo', overdueOnly: false }))}
        {chip('summary-overdue', 'Overdue', summary.overdue, () => set({ tab: 'todo', overdueOnly: !filters.overdueOnly }), true)}
        {chip('summary-review', 'To review', summary.review, () => set({ tab: 'review', overdueOnly: false }))}
      </div>

      <div role="tablist" aria-label="Show" className="flex gap-1 overflow-x-auto pb-1 -mx-1 px-1">
        {TABS.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={filters.tab === t.id} data-testid={`tab-${t.id}`}
            onClick={() => set({ tab: t.id, overdueOnly: t.id === 'todo' ? filters.overdueOnly : false })}
            className={`whitespace-nowrap rounded-full px-3.5 py-2 text-sm font-semibold min-h-[40px] ${filters.tab === t.id ? 'bg-emerald-600 text-white' : 'bg-gray-100 dark:bg-white/10 text-gray-700 dark:text-gray-300'}`}>
            {t.label} <span className="opacity-70">{counts[t.id]}</span>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <label className="relative sm:col-span-1">
          <span className="sr-only">Search</span>
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden />
          <input type="search" data-testid="search" value={filters.q} onChange={e => set({ q: e.target.value })} placeholder="Search number, title, place, person" className="giq-input w-full pl-9" />
        </label>
        <select aria-label="Kind" data-testid="kind-filter" value={filters.kind} onChange={e => set({ kind: e.target.value as Filters['kind'] })} className="giq-input">
          <option value="all">All kinds</option>
          {KINDS.map(k => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
        </select>
        <select aria-label="Project" data-testid="project-filter" value={filters.project} onChange={e => set({ project: e.target.value })} className="giq-input">
          <option value="all">All projects</option>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
        </select>
      </div>
      {filters.overdueOnly && <p className="text-xs text-red-600 dark:text-red-400" data-testid="overdue-note">Showing only what is overdue. <button type="button" className="underline" onClick={() => set({ overdueOnly: false })}>Show all</button></p>}

      {!ready ? (
        <p role="status" className="text-sm text-gray-500 dark:text-gray-400 py-8 text-center" data-testid="loading">Loading inspections…</p>
      ) : records.length === 0 ? (
        <div className="text-center py-10 rounded-2xl border border-dashed border-gray-300 dark:border-dark-border" data-testid="empty">
          <p className="font-semibold text-gray-900 dark:text-white">No inspections yet</p>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">{kinds.length > 0 ? 'Use New to plan an inspection or an audit, or to run a quick check.' : 'Nothing has been planned for you to see yet.'}</p>
        </div>
      ) : shown.length === 0 ? (
        <div className="text-center py-10 rounded-2xl border border-dashed border-gray-300 dark:border-dark-border" data-testid="nothing-matches">
          <p className="font-semibold text-gray-900 dark:text-white">Nothing matches</p>
          {(anyFilter || filters.tab !== 'all') && <button type="button" className="mt-2 text-sm underline text-emerald-700 dark:text-emerald-400" onClick={() => setFilters({ ...NO_FILTERS, tab: 'all' })}>Show everything</button>}
        </div>
      ) : (
        <ul className="space-y-2" data-testid="record-list">
          {shown.map(r => {
            const stage = normalizeStage(r.status);
            const todo = stage === 'scheduled' || stage === 'in_progress';
            const due = todo && r.due_date ? dueText(r.due_date, today) : null;
            const score = scoreText(r);
            const where = [projectName(r.project_id), r.location?.text].filter(Boolean).join(' · ');
            return (
              <li key={r.id}>
                <button type="button" data-testid={`record-${r.id}`} onClick={() => setOpenId(r.id as string)}
                  className="w-full text-left rounded-2xl border border-gray-200 dark:border-dark-border bg-white dark:bg-dark-card p-4 hover:border-emerald-400 transition">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-gray-500 dark:text-gray-400">{r.number}</span>
                    <KindBadge kind={kindOf(r)} />
                    <StageBadge status={r.status} />
                    {isOverdue(r, today) && <Badge color="red" size="sm">Overdue</Badge>}
                  </div>
                  <p className="mt-1.5 font-semibold text-gray-900 dark:text-white">{r.title}</p>
                  {where && <p className="text-xs text-gray-500 dark:text-gray-400">{where}</p>}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
                    <span>Conductor: {nameOf(r.conductor_id)}</span>
                    {due && <span className={due.overdue ? 'text-red-600 dark:text-red-400 font-semibold' : ''}>{due.text}</span>}
                    {score && <span data-testid={`score-${r.id}`}>{score}</span>}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {legacy.length > 0 && (
        <details className="rounded-2xl border border-gray-200 dark:border-dark-border p-4" data-testid="legacy-panel">
          <summary className="cursor-pointer text-sm font-semibold text-gray-900 dark:text-white">Older records from before the numbered system ({legacy.length})</summary>
          <p className="mt-2 text-xs text-gray-600 dark:text-gray-400">{LEGACY_MESSAGE}</p>
          <ul className="mt-2 divide-y divide-gray-100 dark:divide-white/10">
            {legacy.slice(0, 50).map(r => (
              <li key={r.id}>
                <button type="button" className="w-full text-left py-2 text-sm text-gray-800 dark:text-gray-200 flex items-center justify-between gap-2" onClick={() => setOpenId(r.id as string)}>
                  <span className="truncate">{r.title || 'Untitled'}</span>
                  <StageBadge status={r.status} />
                </button>
              </li>
            ))}
          </ul>
          {legacy.length > 50 && <p className="mt-2 text-xs text-gray-500">…and {legacy.length - 50} more.</p>}
        </details>
      )}
      {upgradedLegacy > 0 && <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="upgraded-note">{upgradedLegacy} older record{upgradedLegacy === 1 ? ' was' : 's were'} moved into the numbered system and appear above.</p>}

      {creating && <InspectionCreateModal onClose={() => setCreating(false)} onCreated={id => { setCreating(false); setOpenId(id); }} />}
      {openId && <InspectionDetailModal id={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
};
