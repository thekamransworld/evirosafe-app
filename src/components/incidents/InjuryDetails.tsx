// Personal injury details are not part of the report any more: they are read from a private document of their own,
// and only when this person may read it (HSE staff, the reporter, the investigator). The database decides for real;
// the check here only saves a request that would be refused.
import React, { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { readInjuryDetails, type InjuryRead } from '../../services/incidentsService';
import { canSeeInjury, injuryRows } from '../../lib/incidents/private';
import { INJURY_TYPES } from '../../lib/incidents/model';

export type InjuryState = InjuryRead | { state: 'loading' };

interface ReportLike { id: string; number?: string; type?: string; reporter_id?: string; investigator_id?: string }
interface ActorLike { id: string; role: string }

/** Where to start: an old report keeps its details inside the report; someone who may not read the document is not asked. */
export function initialInjuryState(report: ReportLike | null | undefined, actor: ActorLike | null | undefined): InjuryState {
  if (!report || !report.number) return { state: 'none' };
  if (!canSeeInjury(report, actor)) return { state: 'restricted' };
  return { state: 'loading' };
}

export function useInjuryDetails(report: ReportLike | null | undefined, actor: ActorLike | null | undefined): InjuryState {
  const [state, setState] = useState<InjuryState>(() => initialInjuryState(report, actor));
  const id = report?.id, number = report?.number, reporter = report?.reporter_id, investigator = report?.investigator_id;
  const actorId = actor?.id, actorRole = actor?.role;
  useEffect(() => {
    const start = initialInjuryState(report, actor);
    setState(start);
    if (start.state !== 'loading' || !id) return;
    let alive = true;
    void readInjuryDetails(id).then(r => { if (alive) setState(r); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, number, reporter, investigator, actorId, actorRole]);
  return state;
}

/** What to say while the details load, or when this person may not see them. Nothing for a report with no injury section. */
export const InjuryNote: React.FC<{ state: InjuryState; type?: string }> = ({ state, type }) => {
  if (!type || !INJURY_TYPES.includes(type)) return null;
  const muted = { color: 'var(--text-muted)' };
  if (state.state === 'loading') return <p className="text-xs py-2" style={muted} data-testid="injury-loading">Loading injury details…</p>;
  if (state.state === 'restricted') {
    return (
      <p className="text-xs py-2 flex items-start gap-1.5" style={muted} data-testid="injury-restricted">
        <Lock className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
        Injury details are restricted to HSE staff, the reporter and the investigator.
      </p>
    );
  }
  if (state.state === 'error') return <p className="text-xs py-2" style={{ color: '#dc2626' }} data-testid="injury-error">Injury details could not be loaded. {state.reason}</p>;
  return null;
};

/**
 * The injury rows and the note, for a report's Overview. `Row` draws one labelled value (the screen's own row). The
 * document is read only when this is on screen. An old report still carries its details inside it, and they show.
 */
export const InjuryRows: React.FC<{
  report: ReportLike & { details?: unknown };
  actor: ActorLike | null | undefined;
  Row: React.ComponentType<{ label: string; value: string }>;
}> = ({ report, actor, Row }) => {
  const injury = useInjuryDetails(report, actor);
  const rows = injury.state === 'ready' ? injuryRows(injury.injury) : injuryRows(report.details as Record<string, unknown> | undefined);
  return (
    <>
      {rows.map(r => <Row key={r.label} label={r.label} value={r.value} />)}
      <InjuryNote state={injury} type={report.type} />
    </>
  );
};
