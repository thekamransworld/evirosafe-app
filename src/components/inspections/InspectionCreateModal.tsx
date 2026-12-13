import React, { useState } from 'react';
import { useNow } from '../ptw/useNow';
import { ymd } from '../../lib/actions/overdue';
import { canCreate, validateNewInspection } from '../../lib/inspections/engine';
import { KIND_LABEL, type Kind } from '../../lib/inspections/model';
import { buildCreateContent, conductorChoices, creatableKinds, textOf } from '../../lib/inspections/ui';
import { ModalShell, personName } from './inspectionsUi';
import { useInspections } from './InspectionsContext';

const KIND_HELP: Record<Kind, string> = {
  inspection: 'Planned for a day, with a conductor and a checklist. It is reviewed and closed by someone else.',
  audit: 'Like an inspection, but only a manager can close it.',
  quick: 'A round or a pre-start check you make now. It is closed when you complete it.',
};

/** Plan or start a record: what kind, what it is called, where, which checklist, who conducts it and when it is due. */
export const InspectionCreateModal: React.FC<{ onClose: () => void; onCreated: (id: string) => void }> = ({ onClose, onCreated }) => {
  const { actor, users, projects, templates, language, create } = useInspections();
  const today = ymd(useNow(60_000));
  const kinds = creatableKinds(actor, canCreate);
  const [kind, setKind] = useState<Kind>(kinds[0] ?? 'inspection');
  const [title, setTitle] = useState('');
  const [projectId, setProjectId] = useState(projects.length === 1 ? projects[0].id : '');
  const [templateId, setTemplateId] = useState('');
  const [dueDate, setDueDate] = useState(today);
  const [conductorId, setConductorId] = useState('');
  const [startNow, setStartNow] = useState(false);
  const [location, setLocation] = useState('');
  const [scope, setScope] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  const tpl = templates.find(t => t.id === templateId);
  const choices = conductorChoices(kind, users, projectId);
  const iCanConduct = !!actor && choices.some(u => u.id === actor.id);
  const stage: 'scheduled' | 'in_progress' = kind === 'quick' || (startNow && iCanConduct) ? 'in_progress' : 'scheduled';
  const effectiveConductor = kind === 'quick' ? '' : stage === 'in_progress' ? (actor?.id ?? '') : conductorId;
  const content = buildCreateContent({ kind, title, projectId, templateId, dueDate, conductorId: effectiveConductor, location, scope }, tpl, language);
  const people = Object.fromEntries(users.map(u => [u.id, { role: u.role ?? '', org_id: u.org_id, status: u.status }]));
  const check = actor ? validateNewInspection(content, stage, actor, { people }) : { ok: false as const, problems: ['Still checking who you are. Wait a moment.'] };
  const problems = check.ok === false ? check.problems : [];

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTried(true);
    setFailure('');
    if (problems.length > 0 || !actor) return;
    setBusy(true);
    const r = await create(content, stage);
    setBusy(false);
    if (r.ok === true) onCreated(r.inspection.id as string); else setFailure(r.reason);
  };

  return (
    <ModalShell title="New record" onClose={onClose} testid="create-modal">
      {kinds.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-gray-400">Your role cannot create inspections.</p>
      ) : (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <div role="radiogroup" aria-label="Kind" className="grid grid-cols-3 gap-2">
            {kinds.map(k => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} data-testid={`kind-${k}`} onClick={() => { setKind(k); setStartNow(false); }}
                className={`rounded-xl border px-2 py-2.5 text-sm font-semibold min-h-[44px] ${kind === k ? 'border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300' : 'border-gray-200 dark:border-dark-border text-gray-700 dark:text-gray-300'}`}>
                {KIND_LABEL[k]}
              </button>
            ))}
          </div>
          <p className="text-xs text-gray-600 dark:text-gray-400" data-testid="kind-help">{KIND_HELP[kind]}</p>

          <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Title
            <input value={title} onChange={e => setTitle(e.target.value)} className="giq-input w-full mt-1" data-testid="field-title" maxLength={200} placeholder="For example: Level 3 housekeeping walk" />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Project
              <select value={projectId} onChange={e => setProjectId(e.target.value)} className="giq-input w-full mt-1" data-testid="field-project">
                <option value="">Choose a project…</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
              </select>
            </label>
            <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Checklist
              <select value={templateId} onChange={e => setTemplateId(e.target.value)} className="giq-input w-full mt-1" data-testid="field-template">
                <option value="">Choose a checklist…</option>
                {templates.map(t => <option key={t.id} value={t.id}>{textOf(t.title, language) || t.id} ({t.items?.length ?? 0} items)</option>)}
              </select>
            </label>
          </div>
          {tpl && <p className="text-xs text-gray-600 dark:text-gray-400" data-testid="template-note">The record gets its own copy of these {(content.items as unknown[]).length} items, so changing the template later never changes it.</p>}

          {kind !== 'quick' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Due
                <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} className="giq-input w-full mt-1" data-testid="field-due" />
              </label>
              <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Conducted by
                <select value={stage === 'in_progress' ? (actor?.id ?? '') : conductorId} disabled={stage === 'in_progress'} onChange={e => setConductorId(e.target.value)} className="giq-input w-full mt-1" data-testid="field-conductor">
                  <option value="">Choose who will conduct it…</option>
                  {choices.map(u => <option key={u.id} value={u.id}>{personName(users, u.id)}</option>)}
                </select>
              </label>
            </div>
          )}
          {kind !== 'quick' && iCanConduct && (
            <label className="flex items-center gap-2 text-sm text-gray-800 dark:text-gray-200">
              <input type="checkbox" checked={startNow} onChange={e => setStartNow(e.target.checked)} data-testid="field-start-now" /> Start it now. I will conduct it.
            </label>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Where <span className="font-normal text-gray-500">(optional)</span>
              <input value={location} onChange={e => setLocation(e.target.value)} className="giq-input w-full mt-1" data-testid="field-location" maxLength={200} />
            </label>
            <label className="block text-sm font-medium text-gray-800 dark:text-gray-200">Scope <span className="font-normal text-gray-500">(optional)</span>
              <input value={scope} onChange={e => setScope(e.target.value)} className="giq-input w-full mt-1" data-testid="field-scope" maxLength={2000} />
            </label>
          </div>

          {tried && problems.length > 0 && (
            <ul role="alert" className="list-disc pl-5 text-sm text-red-600 dark:text-red-400 space-y-0.5" data-testid="problems">
              {problems.map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          )}
          {failure && <p role="alert" className="text-sm text-red-600 dark:text-red-400" data-testid="failure">{failure}</p>}

          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} className="giq-btn-secondary">Cancel</button>
            <button type="submit" disabled={busy} className="giq-btn-primary" data-testid="create-submit">{busy ? 'Creating…' : stage === 'in_progress' ? 'Create and start' : 'Create'}</button>
          </div>
        </form>
      )}
    </ModalShell>
  );
};
