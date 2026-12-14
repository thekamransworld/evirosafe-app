// Conducting a record on screen: an answer per item, a finding for what failed, photos, and where the answers are saved.
import React, { useEffect, useRef, useState } from 'react';
import { uploadFileToCloud } from '../../services/storageService';
import { findingProblems, scoreInspection, type Finding, type InspectionDoc } from '../../lib/inspections/engine';
import { ANSWER_LABEL, FINDING_ANSWERS, MAX, RISKS, type AnswerValue } from '../../lib/inspections/model';
import { createAutosave, type SaveView } from '../../lib/inspections/autosave';
import { addEvidence, addFinding, clearAnswer, editFinding, ownerChoices, removeEvidence, removeFinding, saveText, setAnswer, setNote } from '../../lib/inspections/ui';
import { personName, safeHref } from './inspectionsUi';
import { useInspections } from './InspectionsContext';

const ORDER: AnswerValue[] = ['pass', 'partial', 'fail', 'na'];
const PICKED: Record<AnswerValue, string> = { pass: 'bg-emerald-600 border-emerald-600 text-white', partial: 'bg-amber-500 border-amber-500 text-white', fail: 'bg-red-600 border-red-600 text-white', na: 'bg-gray-500 border-gray-500 text-white' };
const IDLE = 'border-gray-300 dark:border-dark-border text-gray-700 dark:text-gray-300';
const tap = 'rounded-lg border py-3 text-sm font-semibold';
const field = 'w-full rounded-lg border border-gray-300 dark:border-dark-border bg-white dark:bg-dark-card p-2 text-sm text-gray-900 dark:text-white';
const link = 'text-xs underline text-gray-600 dark:text-gray-400 py-2';
const newId = () => `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

interface Props {
  record: InspectionDoc;
  /** Filled while the panel is open. Called before any step: writes waiting text, and says why the step must wait. */
  guard: React.MutableRefObject<(() => string) | null>;
}

export const ConductPanel: React.FC<Props> = ({ record, guard }) => {
  const { users, save, durable } = useInspections();
  const saveRef = useRef(save);
  saveRef.current = save;
  const [view, setView] = useState<SaveView>(() => ({ draft: { answers: record.answers ?? {}, findings: record.findings ?? [] }, state: 'idle', problem: '' }));
  const [saver] = useState(() => createAutosave(view.draft, (next, base) => saveRef.current(record.id as string, next, base), setView));
  const uploading = useRef(false);
  const alive = useRef(true);
  const [photo, setPhoto] = useState({ finding: '', busy: false, problem: '' });
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine !== false);

  useEffect(() => {
    const flush = () => saver.flush();
    const net = () => setOnline(navigator.onLine !== false);
    alive.current = true;
    guard.current = () => { flush(); return uploading.current ? 'A photo is still uploading. Wait for it to finish.' : ''; };
    window.addEventListener('online', net);
    window.addEventListener('offline', net);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      flush();
      alive.current = false;
      guard.current = null;
      window.removeEventListener('online', net);
      window.removeEventListener('offline', net);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [saver, guard]);

  const { draft, state, problem } = view;
  const items = record.items ?? [];
  const score = scoreInspection(items, draft.answers);
  const owners = ownerChoices(users, record.project_id ?? '');
  const flush = () => saver.flush();
  // Past this many findings the engine refuses every save, answers included.
  const room = draft.findings.length < MAX.findings;

  const addPhoto = async (finding: string, file: File) => {
    uploading.current = true;
    setPhoto({ finding, busy: true, problem: '' });
    try {
      const url = await uploadFileToCloud(file, 'inspections');
      if (!url?.startsWith('https://')) throw new Error('No secure link came back.');
      // Closed while uploading: writing this screen's old list now could undo what was recorded since.
      if (!alive.current) return;
      saver.edit(d => addEvidence(d, finding, url, file.name.slice(0, MAX.title)));
      setPhoto({ finding: '', busy: false, problem: '' });
    } catch (e) {
      setPhoto({ finding, busy: false, problem: `Upload failed, nothing was attached. ${(e as Error).message}` });
    } finally {
      uploading.current = false;
    }
  };

  const card = (f: Finding) => {
    if (f.action_id) {
      return (
        <div key={f.id} data-testid={`finding-${f.id}`} className="rounded-xl border border-gray-200 dark:border-dark-border p-3 text-sm">
          <p className="text-gray-900 dark:text-white">{f.description}</p>
          <p className="text-xs text-gray-500">Already action {f.action_ref}: change the action, not the finding.</p>
        </div>
      );
    }
    const problems = findingProblems(f);
    return (
      <div key={f.id} data-testid={`finding-${f.id}`} className="space-y-2 rounded-xl border border-red-200 dark:border-red-500/30 p-3">
        <textarea className={field} rows={2} maxLength={MAX.text} aria-label="What is wrong" placeholder="What is wrong?" value={f.description}
          onChange={e => saver.edit(d => editFinding(d, f.id, { description: e.target.value }), true)} onBlur={flush} />
        <div className="grid grid-cols-4 gap-2" role="group" aria-label="Risk">
          {RISKS.map(r => (
            <button key={r} type="button" data-testid={`risk-${f.id}-${r}`} aria-pressed={f.risk === r} className={`${tap} ${f.risk === r ? 'bg-gray-800 border-gray-800 text-white dark:bg-gray-100 dark:border-gray-100 dark:text-gray-900' : IDLE}`}
              onClick={() => saver.edit(d => editFinding(d, f.id, { risk: r }))}>{r}</button>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <select className={field} aria-label="Owner" value={f.owner_id} onChange={e => saver.edit(d => editFinding(d, f.id, { owner_id: e.target.value }))}>
            <option value="">Who is responsible?</option>
            {owners.map(u => <option key={u.id} value={u.id}>{u.name || u.email || u.id}</option>)}
            {f.owner_id && !owners.some(u => u.id === f.owner_id) && <option value={f.owner_id}>{personName(users, f.owner_id)}</option>}
          </select>
          <input type="date" className={field} aria-label="Due date" value={f.due_date}
            onChange={e => { const due_date = e.target.value; if (!due_date || /^\d{4}-\d{2}-\d{2}$/.test(due_date)) saver.edit(d => editFinding(d, f.id, { due_date }), true); }} onBlur={flush} />
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {(f.evidence ?? []).map((e, i) => (
            <span key={e.url} className="flex items-center gap-1">
              <a href={safeHref(e.url) || undefined} target="_blank" rel="noopener noreferrer" className="underline text-emerald-700 dark:text-emerald-400">Photo {i + 1}</a>
              <button type="button" className="p-2" aria-label={`Remove photo ${i + 1}`} onClick={() => saver.edit(d => removeEvidence(d, f.id, e.url))}>✕</button>
            </span>
          ))}
          {(f.evidence?.length ?? 0) < MAX.evidence && (
            <label className={`rounded-lg border px-3 py-2 font-semibold ${IDLE} ${!online || photo.busy ? 'opacity-50' : 'cursor-pointer'}`}>
              {photo.busy && photo.finding === f.id ? 'Uploading…' : online ? 'Add photo' : 'Photos need a connection'}
              <input type="file" accept="image/*" className="sr-only" data-testid={`photo-${f.id}`} disabled={!online || photo.busy}
                onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void addPhoto(f.id, file); }} />
            </label>
          )}
        </div>
        {photo.finding === f.id && photo.problem && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{photo.problem}</p>}
        {problems.length > 0 && <ul className="text-xs text-amber-700 dark:text-amber-400">{problems.map(p => <li key={p}>{p}</li>)}</ul>}
        <button type="button" className={link} onClick={() => saver.edit(d => removeFinding(d, f.id))}>Remove finding</button>
      </div>
    );
  };

  return (
    <section aria-label="Checklist" data-testid="conduct" className="space-y-4">
      <div className="sticky top-0 z-10 bg-white dark:bg-dark-card border-b border-gray-200 dark:border-dark-border py-2 text-sm">
        <p className="text-gray-900 dark:text-white" data-testid="conduct-progress">
          Answered {score.items - score.unanswered} of {score.items} · Score {typeof score.percent === 'number' ? `${score.percent}%` : 'not available'}
        </p>
        <p role="status" data-testid="save-status" className={`text-xs ${state === 'failed' || !durable ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>{saveText(state, problem, durable, online)}</p>
      </div>
      <ul className="space-y-5">
        {items.map(it => {
          const a = draft.answers[it.id];
          return (
            <li key={it.id} data-testid={`item-${it.id}`} className="space-y-2">
              {it.section && <p className="text-[11px] uppercase tracking-wide text-gray-400">{it.section}</p>}
              <p className="text-sm text-gray-900 dark:text-white">{it.text}</p>
              {!a && <p className="text-xs text-gray-400">Not answered</p>}
              <div className="grid grid-cols-4 gap-2" role="group" aria-label={it.text}>
                {ORDER.map(v => (
                  <button key={v} type="button" data-testid={`answer-${it.id}-${v}`} aria-pressed={a?.value === v} className={`${tap} ${a?.value === v ? PICKED[v] : IDLE}`}
                    onClick={() => saver.edit(d => setAnswer(d, it.id, v, newId))}>{v === 'na' ? 'N/A' : ANSWER_LABEL[v]}</button>
                ))}
              </div>
              {a && (
                <div className="flex items-center gap-2">
                  <input className={field} maxLength={MAX.note} placeholder="Note (optional)" aria-label={`Note: ${it.text}`} value={a.note ?? ''}
                    onChange={e => saver.edit(d => setNote(d, it.id, e.target.value), true)} onBlur={flush} />
                  <button type="button" className={link} onClick={() => saver.edit(d => clearAnswer(d, it.id))}>Clear</button>
                </div>
              )}
              {draft.findings.filter(f => f.item_id === it.id).map(card)}
              {a && room && FINDING_ANSWERS.includes(a.value as AnswerValue) && <button type="button" className={link} onClick={() => saver.edit(d => addFinding(d, newId(), it.id))}>Add another finding</button>}
            </li>
          );
        })}
      </ul>
      {draft.findings.filter(f => !f.item_id).map(card)}
      {room && <button type="button" data-testid="add-general" className={`${tap} ${IDLE} w-full`} onClick={() => saver.edit(d => addFinding(d, newId()))}>Add a finding not on the checklist</button>}
    </section>
  );
};
