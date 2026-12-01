import React, { useState } from 'react';
import { Lock, ShieldAlert } from 'lucide-react';
import { useAppContext, useDataContext } from '../../contexts';
import {
  CLASSIFICATIONS, MIN_JUSTIFICATION_CHARS, MIN_REASON_CHARS, MIN_SUMMARY_CHARS, REVIEWERS, ROOT_CAUSES, SEVERITY_LABEL,
  SEVERITY_MAX, SEVERITY_MIN, STAGE_HELP, STAGE_LABEL, STEPS, rcaRequired, type StepId,
} from '../../lib/incidents/model';
import {
  availableSteps, normalizeStage, prepareTransition, LEGACY_MESSAGE, type IncidentDoc, type StepFields,
} from '../../lib/incidents/engine';
import { Badge } from '../ui/Badge';
import { personName } from '../actions/actionsUi';

const TONE: Record<string, string> = {
  primary: 'bg-emerald-600 hover:bg-emerald-700 text-white',
  neutral: 'bg-gray-200 hover:bg-gray-300 text-gray-800 dark:bg-white/10 dark:hover:bg-white/20 dark:text-white',
  warning: 'bg-amber-500 hover:bg-amber-600 text-white',
  danger: 'bg-red-600 hover:bg-red-700 text-white',
};
const FIELD = 'giq-input w-full mt-1';
const LABEL = 'block text-xs font-semibold text-gray-700 dark:text-gray-300';

interface Draft { classification: string; actual: string; potential: string; investigator: string; rootCause: string; rcaId: string }
const EMPTY: Draft = { classification: '', actual: '', potential: '', investigator: '', rootCause: '', rcaId: '' };

/**
 * Where this report is in its life and what this person can do next: the number, the stage, the signed records
 * (triage, investigation, closure), and a bar of steps. Every step the person cannot take says why. The same
 * checks the database enforces are run here first, so a problem shows up before anything is sent.
 */
export const IncidentWorkflow: React.FC<{ report: IncidentDoc }> = ({ report: shown }) => {
  const { reportList, actionActor, handleIncidentStep, gateContextFor, rcaRecords } = useDataContext();
  const { usersList } = useAppContext();
  const report = ((reportList as unknown as IncidentDoc[]).find(r => r.id === shown.id) ?? shown) as IncidentDoc;

  const [open, setOpen] = useState<{ id: StepId; override: boolean } | null>(null);
  const [note, setNote] = useState('');
  const [justification, setJustification] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  const stage = normalizeStage(report.status);
  const ctx = gateContextFor(report.id);
  const investigators = (usersList ?? []).filter((u: any) => (!u.status || u.status === 'active') && (REVIEWERS as readonly string[]).includes(u.role) && (!report.org_id || u.org_id === report.org_id));
  const mineRcas = ((rcaRecords ?? []) as Array<{ id: string; report_id: string; title?: string }>).filter(r => r.report_id === report.id);

  if (!report.number) {
    return (
      <p role="status" className="text-sm rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-900 dark:text-amber-200 px-3 py-2" data-testid="incident-legacy">{LEGACY_MESSAGE}</p>
    );
  }
  if (!actionActor) return <p className="text-sm text-gray-500">Checking who you are…</p>;

  const options = availableSteps(report, actionActor, ctx);
  const needsForm = (id: StepId, override: boolean) => STEPS[id].reason || override || id === 'assign_investigation' || id === 'reassign_investigator';

  const reset = () => { setOpen(null); setNote(''); setJustification(''); setDraft(EMPTY); setProblem(''); };
  const begin = (id: StepId, override: boolean) => {
    setProblem(''); setNote(''); setJustification('');
    setDraft({ ...EMPTY, investigator: report.investigator_id ?? '', rcaId: mineRcas[0]?.id ?? '', potential: '', actual: '' });
    setOpen({ id, override });
  };

  const fieldsFor = (id: StepId): StepFields => {
    if (id === 'assign_investigation') return { classification: draft.classification, actual_severity: Number(draft.actual), potential_severity: Number(draft.potential), investigator_id: draft.investigator };
    if (id === 'reassign_investigator') return { investigator_id: draft.investigator };
    if (id === 'complete_investigation') return { root_cause: draft.rootCause || undefined, rca_id: draft.rcaId || undefined };
    return {};
  };

  const run = async (id: StepId, override: boolean, withForm: boolean) => {
    const opts = withForm ? { note, justification: override ? justification : undefined, fields: fieldsFor(id) } : {};
    const dry = prepareTransition({ doc: report, step: id, actor: actionActor, now: Date.now(), note: (opts as any).note, justification: (opts as any).justification, fields: (opts as any).fields, context: ctx });
    if (dry.ok === false) { setProblem(dry.reason); return; }
    setBusy(true);
    const r = await handleIncidentStep(report.id, id, opts);
    setBusy(false);
    if (r.ok === true) reset(); else setProblem(r.reason);
  };

  const liveRca = open?.id === 'assign_investigation' && draft.actual && draft.potential && draft.classification
    ? rcaRequired(Number(draft.actual), Number(draft.potential), draft.classification) : null;

  const T = report.triage;
  return (
    <div className="space-y-4" data-testid="incident-workflow">
      <div className="rounded-xl border border-gray-200 dark:border-dark-border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-bold text-gray-900 dark:text-white" data-testid="incident-number">{report.number}</span>
          {stage && <Badge color="gray" size="sm">{STAGE_LABEL[stage]}</Badge>}
          {T?.rca_required && <Badge color="red" size="sm">Root-cause analysis required</Badge>}
          {report.upgraded && <Badge color="gray" size="sm">Upgraded</Badge>}
        </div>
        {stage && <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">{STAGE_HELP[stage]}</p>}
      </div>

      {(T || report.investigator_id || report.investigation || report.closure) && (
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3 text-sm" data-testid="incident-records">
          {T && <div><dt className="text-[11px] uppercase tracking-wide text-gray-500">Classification</dt><dd className="text-gray-900 dark:text-gray-100">{T.classification}</dd></div>}
          {T && <div><dt className="text-[11px] uppercase tracking-wide text-gray-500">Severity (actual / potential)</dt><dd className="text-gray-900 dark:text-gray-100">{T.actual_severity} / {T.potential_severity}</dd></div>}
          {report.investigator_id && <div><dt className="text-[11px] uppercase tracking-wide text-gray-500">Investigator</dt><dd className="text-gray-900 dark:text-gray-100">{personName(usersList, report.investigator_id)}</dd></div>}
          {report.investigation && <div className="col-span-2 sm:col-span-3"><dt className="text-[11px] uppercase tracking-wide text-gray-500">Investigation summary</dt><dd className="text-gray-900 dark:text-gray-100 whitespace-pre-wrap">{report.investigation.summary}</dd></div>}
          {report.closure?.note && <div className="col-span-2 sm:col-span-3"><dt className="text-[11px] uppercase tracking-wide text-gray-500">Closure note</dt><dd className="text-gray-900 dark:text-gray-100 whitespace-pre-wrap">{report.closure.note}</dd></div>}
        </dl>
      )}

      {options.length === 0 ? (
        <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="incident-bar">Nothing to do on this report at the moment.</p>
      ) : (
        <div data-testid="incident-bar" className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {options.map(o => {
              const id = o.def.id;
              const usable = o.enabled;
              return (
                <button
                  key={id} type="button" data-testid={`istep-${id}`} disabled={!usable || busy} aria-disabled={!usable}
                  title={usable ? undefined : o.reason}
                  onClick={() => (needsForm(id, !!o.needsOverride) ? begin(id, !!o.needsOverride) : void run(id, false, false))}
                  className={`px-4 py-2.5 min-h-[44px] rounded-xl text-sm font-semibold transition disabled:opacity-40 disabled:cursor-not-allowed ${usable ? TONE[o.def.tone] : 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-500'}`}
                >
                  {!usable && <Lock className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" aria-hidden />}
                  {usable && o.needsOverride && <ShieldAlert className="inline w-3.5 h-3.5 mr-1.5 -mt-0.5" aria-hidden />}
                  {o.def.label}
                </button>
              );
            })}
          </div>
          <ul className="space-y-1">
            {options.filter(o => !o.enabled || o.needsOverride).map(o => (
              <li key={o.def.id} data-testid={`iblocked-${o.def.id}`} className="text-xs text-gray-600 dark:text-gray-400">
                <strong className="font-semibold">{o.def.label}:</strong> {o.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {problem && !open && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{problem}</p>}

      {open && (
        <form data-testid="istep-form" onSubmit={e => { e.preventDefault(); void run(open.id, open.override, true); }}
          className="rounded-xl border border-gray-200 dark:border-dark-border p-3 space-y-3 bg-gray-50 dark:bg-white/5">
          <p className="text-sm font-semibold text-gray-900 dark:text-white">{STEPS[open.id].label}</p>

          {open.id === 'assign_investigation' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className={LABEL}>Classification
                <select value={draft.classification} onChange={e => setDraft({ ...draft, classification: e.target.value })} className={FIELD} data-testid="triage-classification">
                  <option value="">Choose…</option>
                  {CLASSIFICATIONS.filter(c => c !== 'To Be Determined').map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
              <label className={LABEL}>Investigator
                <select value={draft.investigator} onChange={e => setDraft({ ...draft, investigator: e.target.value })} className={FIELD} data-testid="triage-investigator">
                  <option value="">Choose…</option>
                  {investigators.map((u: any) => <option key={u.id} value={u.id}>{personName(usersList, u.id)}</option>)}
                </select>
              </label>
              <label className={LABEL}>Actual severity
                <select value={draft.actual} onChange={e => setDraft({ ...draft, actual: e.target.value })} className={FIELD} data-testid="triage-actual">
                  <option value="">Choose…</option>
                  {Array.from({ length: SEVERITY_MAX - SEVERITY_MIN + 1 }, (_, i) => SEVERITY_MIN + i).map(n => <option key={n} value={n}>{SEVERITY_LABEL[n]}</option>)}
                </select>
              </label>
              <label className={LABEL}>Potential severity (worst credible outcome)
                <select value={draft.potential} onChange={e => setDraft({ ...draft, potential: e.target.value })} className={FIELD} data-testid="triage-potential">
                  <option value="">Choose…</option>
                  {Array.from({ length: SEVERITY_MAX - SEVERITY_MIN + 1 }, (_, i) => SEVERITY_MIN + i).map(n => <option key={n} value={n}>{SEVERITY_LABEL[n]}</option>)}
                </select>
              </label>
              {liveRca !== null && (
                <p className={`sm:col-span-2 text-xs rounded-lg px-3 py-2 ${liveRca ? 'bg-red-50 text-red-800 dark:bg-red-900/20 dark:text-red-200' : 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300'}`} data-testid="triage-rca-hint">
                  {liveRca ? 'A root-cause analysis (RCA) will be required before the investigation can be completed.' : 'No root-cause analysis is required at this severity (you can still do one).'}
                </p>
              )}
            </div>
          )}

          {open.id === 'reassign_investigator' && (
            <label className={LABEL}>New investigator
              <select value={draft.investigator} onChange={e => setDraft({ ...draft, investigator: e.target.value })} className={FIELD} data-testid="reassign-investigator">
                <option value="">Choose…</option>
                {investigators.map((u: any) => <option key={u.id} value={u.id}>{personName(usersList, u.id)}</option>)}
              </select>
            </label>
          )}

          {open.id === 'complete_investigation' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className={LABEL}>Root cause (optional)
                <select value={draft.rootCause} onChange={e => setDraft({ ...draft, rootCause: e.target.value })} className={FIELD} data-testid="inv-rootcause">
                  <option value="">Not stated</option>
                  {ROOT_CAUSES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
              <label className={LABEL}>Root-cause analysis{report.triage?.rca_required ? ' (required)' : ' (optional)'}
                <select value={draft.rcaId} onChange={e => setDraft({ ...draft, rcaId: e.target.value })} className={FIELD} data-testid="inv-rca">
                  <option value="">None</option>
                  {mineRcas.map(r => <option key={r.id} value={r.id}>{r.title || r.id}</option>)}
                </select>
              </label>
              {report.triage?.rca_required && mineRcas.length === 0 && (
                <p className="sm:col-span-2 text-xs text-red-700 dark:text-red-300" data-testid="inv-rca-missing">No root-cause analysis is linked to this report yet. Close this and use "Investigate (RCA)" first.</p>
              )}
            </div>
          )}

          {STEPS[open.id].reason && (
            <label className={LABEL}>
              {open.id === 'complete_investigation' ? 'Investigation summary: what happened and why' : 'Written note'} · at least {STEPS[open.id].minNote ?? MIN_REASON_CHARS} characters
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={open.id === 'complete_investigation' ? 5 : 3} className={FIELD} data-testid="istep-note" />
            </label>
          )}
          {open.override && (
            <label className="block text-xs font-semibold text-amber-800 dark:text-amber-200">
              Written justification for the override · at least {MIN_JUSTIFICATION_CHARS} characters. It is kept in the history and flagged.
              <textarea value={justification} onChange={e => setJustification(e.target.value)} rows={2} className={FIELD} data-testid="istep-justification" />
            </label>
          )}
          {problem && <p role="alert" className="text-sm text-red-600 dark:text-red-400" data-testid="istep-problem">{problem}</p>}
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={reset} className="giq-btn-secondary text-sm">Cancel</button>
            <button type="submit" disabled={busy} className="giq-btn-primary text-sm" data-testid="istep-submit">{busy ? 'Saving…' : STEPS[open.id].label}</button>
          </div>
        </form>
      )}
    </div>
  );
};
