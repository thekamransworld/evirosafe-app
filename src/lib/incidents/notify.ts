// Who should hear about a step, and what to tell them. Pure. Every document carries org_id and the fields the
// notification screen reads (see src/lib/shared/notifications.ts). Who is told comes from NOTIFY in model.ts.

import { NOTIFY, type Audience, type NotifyStep, type Stage } from './model';
import type { NotificationInput, NotificationType, NotifSeverity } from '../shared/notifications';

export type { NotifyStep };

export interface NotifyUser {
  id: string;
  org_id: string;
  role: string;
  name?: string;
  project_ids?: string[];
  status?: string;
}

export interface NotifyReport {
  id?: string;
  org_id: string;
  project_id?: string;
  number?: string;
  type?: string;
  reporter_id: string;
  investigator_id?: string;
}

const MAX_RECIPIENTS = 25;
const active = (u: NotifyUser, r: NotifyReport) => u.org_id === r.org_id && (!u.status || u.status === 'active');
const onProject = (u: NotifyUser, r: NotifyReport) =>
  active(u, r) && (u.role === 'ADMIN' || u.role === 'ORG_ADMIN' || !r.project_id || (u.project_ids ?? []).includes(r.project_id));

const VERB: Record<NotifyStep, string> = {
  create: 'was reported',
  submit: 'was submitted',
  start_review: 'is now being reviewed by HSE',
  assign_investigation: 'was classified and an investigator was assigned',
  reassign_investigator: 'has a new investigator',
  complete_investigation: 'investigation is complete and it is awaiting closure',
  send_back_investigation: 'was sent back to investigation',
  close: 'was closed',
  file_record: 'was filed for the record',
  reopen: 'was reopened',
  withdraw: 'was withdrawn by the reporter',
  cancel: 'was cancelled',
  add_note: 'has a new note',
  acknowledge: 'was acknowledged',
};
const WITH_REASON: readonly NotifyStep[] = ['send_back_investigation', 'reopen', 'withdraw', 'cancel', 'reassign_investigator', 'add_note'];
const SEVERITY: Partial<Record<NotifyStep, NotifSeverity>> = { create: 'warning', submit: 'warning', close: 'success', file_record: 'success', reopen: 'warning', cancel: 'warning', send_back_investigation: 'warning' };

export function planNotifications(args: {
  report: NotifyReport;
  step: NotifyStep;
  to: Stage;
  actorId: string;
  users: NotifyUser[];
  note?: string;
  prevInvestigatorId?: string;
}): NotificationInput[] {
  const { report, step, actorId, users, note } = args;
  const person = (id?: string) => users.filter(u => !!id && u.id === id && active(u, report));
  const groups: Record<Audience, NotifyUser[]> = {
    reporter: person(report.reporter_id),
    hse_managers: users.filter(u => u.role === 'HSE_MANAGER' && onProject(u, report)),
    investigator: person(report.investigator_id),
    previous_investigator: args.prevInvestigatorId && args.prevInvestigatorId !== report.investigator_id ? person(args.prevInvestigatorId) : [],
  };
  const to_: NotifyUser[] = (NOTIFY[step] ?? []).flatMap(a => groups[a]);

  const ref = report.number ?? 'A report';
  const label = report.type ? `${ref} (${report.type})` : ref;
  const type: NotificationType = step === 'create' || step === 'submit' ? 'incident_submitted' : step === 'assign_investigation' || step === 'reassign_investigator' ? 'incident_assigned' : 'system';
  const tail = note && WITH_REASON.includes(step) ? ` Reason: ${note.trim().slice(0, 140)}` : '';
  const title = [report.number, report.type].filter(Boolean).join(' · ').slice(0, 200) || 'Incident report';

  const seen = new Set<string>();
  const out: NotificationInput[] = [];
  for (const u of to_) {
    if (u.id === actorId || seen.has(u.id)) continue;
    seen.add(u.id);
    const gone = groups.previous_investigator.some(p => p.id === u.id);
    out.push({
      org_id: report.org_id, user_id: u.id, type, severity: SEVERITY[step] ?? 'info', title,
      message: gone ? `${label} was reassigned to another investigator.${tail}` : `${label} ${VERB[step]}.${tail}`,
      link_page: 'reports',
      ...(report.id ? { link_id: report.id } : {}),
    });
    if (out.length >= MAX_RECIPIENTS) break;
  }
  return out;
}
