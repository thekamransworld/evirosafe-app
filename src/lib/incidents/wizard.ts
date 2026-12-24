// The guided "report an incident" wizard collects a flat set of answers (incident_type, incident_date, ...). Before
// the new incident system those answers were stored as they came, which is not the shape of a report (no type,
// no location object, no details). This turns them into a proper report. Pure.

import { REPORT_TYPES } from './model';
import { localDateISO } from '../localDate';

const TYPE_MAP: Record<string, (typeof REPORT_TYPES)[number]> = {
  'Near Miss': 'Near Miss',
  'First Aid Case': 'First Aid Case (FAC)',
  'Medical Treatment Case': 'Medical Treatment Case (MTC)',
  'Lost Time Injury': 'Lost Time Injury (LTI)',
  'Fatality': 'Accident',
  'Property Damage': 'Property / Asset Damage',
  'Environmental Incident': 'Environmental Incident',
  'Unsafe Act': 'Unsafe Act',
  'Unsafe Condition': 'Unsafe Condition',
  'Fire / Explosion': 'Fire Event',
  'Chemical Spill': 'Environmental Incident',
  'Vehicle Accident': 'Accident',
};

const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function wizardToContent(w: Record<string, any>): Record<string, unknown> {
  const time = s(w.incident_time) || '00:00';
  const date = s(w.incident_date) || localDateISO();
  const severity = Math.min(5, Math.max(1, parseInt(String(w.severity), 10) || 1));
  const immediate = [s(w.immediate_action), s(w.first_aid) ? `First aid: ${s(w.first_aid)}` : ''].filter(Boolean).join('\n');
  return {
    type: TYPE_MAP[s(w.incident_type)] ?? 'Incident',
    project_id: s(w.project_id),
    occurred_at: `${date}T${time}`,
    location: { text: s(w.location), specific_area: s(w.specific_location) },
    description: s(w.description),
    conditions: s(w.contributing_factors),
    immediate_actions: immediate,
    risk_pre_control: { severity, likelihood: 1 },
    details: {
      source: 'guided wizard',
      reported_incident_type: s(w.incident_type),
      reported_severity: s(w.severity),
      likelihood_assessed: false,
      reporter_name: s(w.reporter_name),
      reporter_role: s(w.reporter_role),
      injured_person: s(w.injured_person),
      injury_type: s(w.injury_type),
      body_part: s(w.body_part),
      witnesses_text: s(w.witnesses),
      area_isolated: !!w.area_isolated,
      management_notified: !!w.management_notified,
      notification_time: s(w.notification_time),
      regulator_notification: !!w.regulator_notification,
    },
  };
}
