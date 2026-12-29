import React, { useState } from 'react';
import { Lock, ShieldAlert } from 'lucide-react';
import { availableSteps, prepareTransition, type ActorLike, type InspectionDoc } from '../../lib/inspections/engine';
import { MIN_JUSTIFICATION_CHARS } from '../../lib/shared/roles';
import { kindOf, STEPS, STAGE_HELP, type StepId } from '../../lib/inspections/model';
import { conductorChoices, stepNeedsForm, stepProblem, type UserLite } from '../../lib/inspections/ui';
import type { StepOptions } from '../../hooks/useInspectionsController';
import type { StepOutcome } from '../../services/inspectionsService';
import { personName } from '../actions/actionsUi';

interface Props {
  record: InspectionDoc;
  actor: ActorLike;
  users: UserLite[];
  onStep: (id: string, step: StepId, opts?: StepOptions) => Promise<StepOutcome>;
}

const TONE: Record<string, string> = {
  primary: 'bg-emerald-600 hover:bg-emerald-700 text-white',
  neutral: 'bg-gray-200 hover:bg-gray-300 text-gray-800 dark:bg-white/10 dark:hover:bg-white/20 dark:text-white',
  warning: 'bg-amber-500 hover:bg-amber-600 text-white',
  danger: 'bg-red-600 hover:bg-red-700 text-white',
};

/**
 * The steps this person has on this record, each with the reason when it is not available: their role, the segregation rule,
 * or a check that is not met yet (an unanswered item, a finding with no owner). A step that needs a note, a justification or a
 * new conductor opens a small form. The engine checks again before anything is sent, so what is refused here is what the
 * database would refuse.
 */
export const InspectionStepBar: React.FC<Props> = ({ record, actor, users, onStep }) => {
  const [open, setOpen] = useState<StepId | null>(null);
  const [note, setNote] = useState('');
  const [justification, setJustification] = useState('');
  const [conductor, setConductor] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  const options = availableSteps(record, actor);
  const kind = kindOf(record);
  const choices = conductorChoices(kind, users, record.project_id ?? '').filter(u => u.id !== record.conductor_id);
  const people = Object.fromEntries(users.map(u => [u.id, { role: u.role ?? '', org_id: u.org_id, status: u.status }]));
  const waiting = (record.findings ?? []).filter(f => !f.action_id).length;

  const reset = () => { setOpen(null); setNote(''); setJustification(''); setConductor(''); setProblem(''); };

  const send = async (id: StepId, opts: StepOptions) => {
    // The same decision the service makes from the server's copy; shown first so it can be fixed without a round trip.
    const dry = prepareTransition({ doc: record, step: id, actor, now: Date.now(), note: opts.note, justification: opts.justification, fields: opts.fields, context: { people } });
    if (dry.ok === false) { setProblem(dry.reason); return; }
    setProblem('');
    setBusy(true);
    const r = await onStep(record.id as string, id, opts);
    setBusy(false);
    if (r.ok === true) reset(); else setProblem(r.reason);
  };

  const current = open ? options.find(o => o.id === open) : undefined;

  if (options.length === 0) {
    return <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="step-bar">Nothing to do on this record at the moment.</p>;
  }

  return (
    <div data-testid="step-bar" className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {options.map(o => {
          const usable = o.enabled || o.needsJustification;
          return (
            <button
              key={o.id} type="button" data-testid={`step-${o.id}`}
              disabled={!usable || busy} aria-disabled={!usable} title={o.enabled ? undefined : o.reason}
              onClick={() => { if (stepNeedsForm(o)) { setProblem(''); setNote(''); setJustification(''); setConductor(''); setOpen(o.id); } else void send(o.id, {}); }}
              className={`px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-semibold transition disabled:opacity-40 disabled:cursor-not-allowed ${usable ? TONE[o.tone] : TONE.neutral}`}
            >
              {!usable && <Lock className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" aria-hidden />}
              {o.needsJustification && <ShieldAlert className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" aria-hidden />}
              {o.label}
            </button>
          );
        })}
      </div>

      {/* Every blocked step says why, in words, and every check that is not met. */}
      <ul className="space-y-2">
        {options.filter(o => !o.enabled).map(o => {
          const failing = o.gates.filter(g => !g.ok);
          return (
            <li key={o.id} data-testid={`blocked-${o.id}`} className="text-xs text-gray-600 dark:text-gray-400">
              <strong className="font-semibold">{o.label}:</strong> {o.reason}
              {failing.length > 1 && (
                <ul className="mt-1 ml-4 list-disc space-y-0.5">
                  {failing.map((g, i) => <li key={i}>{g.reason ?? g.label}</li>)}
                </ul>
              )}
            </li>
          );
        })}
      </ul>

      {options.some(o => o.id === 'hand_over' && o.enabled) && (
        <p className="text-xs text-gray-600 dark:text-gray-400" data-testid="handover-hint">
          A reviewer turns the findings into actions and closes this check.
        </p>
      )}

      {waiting > 0 && options.some(o => STEPS[o.id].createsActions && o.enabled) && (
        <p className="text-xs text-gray-600 dark:text-gray-400" data-testid="actions-hint">
          {waiting === 1 ? '1 finding becomes a corrective action' : `${waiting} findings become corrective actions`} when this is sent, each with its owner and due date.
        </p>
      )}

      {open && current && (
        <form
          data-testid="step-form"
          onSubmit={e => { e.preventDefault(); const p = stepProblem(current, note, justification, conductor); if (p) { setProblem(p); return; } void send(open, { note: note.trim() || undefined, justification: current.needsJustification ? justification : undefined, fields: open === 'reassign' ? { conductor_id: conductor } : undefined }); }}
          className="rounded-xl border border-gray-200 dark:border-dark-border p-3 space-y-3 bg-gray-50 dark:bg-white/5"
        >
          <p className="text-sm font-semibold text-gray-900 dark:text-white">{current.label}</p>
          <p className="text-xs text-gray-600 dark:text-gray-400">{STAGE_HELP[STEPS[current.id].to === 'SAME' ? (record.status as never) : STEPS[current.id].to as never] ?? ''}</p>
          {open === 'reassign' && (
            <label className="block text-xs text-gray-600 dark:text-gray-400">New conductor
              <select value={conductor} onChange={e => setConductor(e.target.value)} className="giq-input w-full mt-1" data-testid="reassign-conductor">
                <option value="">Choose who will conduct it…</option>
                {choices.map(u => <option key={u.id} value={u.id}>{personName(users, u.id)}</option>)}
              </select>
            </label>
          )}
          {current.needsNote && (
            <label className="block text-xs text-gray-600 dark:text-gray-400">Written note · at least {current.minNote} characters
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={3} className="giq-input w-full mt-1" data-testid="step-note" />
            </label>
          )}
          {current.needsJustification && (
            <label className="block text-xs text-amber-800 dark:text-amber-200">Written justification for the override · at least {MIN_JUSTIFICATION_CHARS} characters. It is kept in the history and flagged.
              <textarea value={justification} onChange={e => setJustification(e.target.value)} rows={2} className="giq-input w-full mt-1" data-testid="step-justification" />
            </label>
          )}
          {problem && <p role="alert" className="text-sm text-red-600 dark:text-red-400" data-testid="step-problem">{problem}</p>}
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={reset} className="giq-btn-secondary text-sm">Cancel</button>
            <button type="submit" disabled={busy} className="giq-btn-primary text-sm" data-testid="step-submit">{busy ? 'Saving…' : current.label}</button>
          </div>
        </form>
      )}
      {!open && problem && <p role="alert" className="text-sm text-red-600 dark:text-red-400" data-testid="step-problem">{problem}</p>}
    </div>
  );
};
