// Who should hear about a step, and what to tell them. Pure. Every document carries org_id and the fields the
// notification screen reads (see src/lib/shared/notifications.ts). Who is told comes from NOTIFY in model.ts.

import { KIND_LABEL, NOTIFY, articleCap, kindOf, type Audience, type NotifyStep, OVERRIDERS, REVIEWERS } from './model';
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

export interface NotifyInspection {
  id?: string;
  org_id: string;
  project_id?: string;
  number?: string;
  kind?: string;
  title?: string;
  conductor_id?: string;
  creator_id?: string;
}

const MAX_RECIPIENTS = 25;
const active = (u: NotifyUser, r: NotifyInspection) => u.org_id === r.org_id && (!u.status || u.status === 'active');
const onProject = (u: NotifyUser, r: NotifyInspection) =>
  active(u, r) && (u.role === 'ADMIN' || u.role === 'ORG_ADMIN' || !r.project_id || (u.project_ids ?? []).includes(r.project_id));

const VERB: Record<NotifyStep, string> = {
  create: 'was assigned to you',
  start: 'was started',
  reassign: 'has a new conductor',
  submit: 'was submitted and is waiting for review',
  complete: 'was completed',
  hand_over: 'was sent to you for review: it has findings that need actions',
  review_close: 'was reviewed and closed',
  send_back: 'was sent back to you',
  close: 'was closed',
  cancel: 'was cancelled',
  reopen: 'was reopened',
  add_note: 'has a new note',
};
const WITH_REASON: readonly NotifyStep[] = ['send_back', 'reopen', 'cancel', 'reassign', 'add_note'];
const SEVERITY: Partial<Record<NotifyStep, NotifSeverity>> = {
  create: 'info', submit: 'warning', send_back: 'warning', cancel: 'warning', reopen: 'warning', close: 'success', complete: 'success', hand_over: 'warning', review_close: 'success',
};

export function planNotifications(args: {
  inspection: NotifyInspection;
  step: NotifyStep;
  actorId: string;
  users: NotifyUser[];
  note?: string;
  /** For a change of conductor: who it was before. */
  prevConductorId?: string;
}): NotificationInput[] {
  const { inspection, step, actorId, users, note } = args;
  const person = (id?: string) => users.filter(u => !!id && u.id === id && active(u, inspection));
  // Whoever can act on a worker's findings: the project's reviewers, or the administrators when the project has no other.
  const reviewing = users.filter(u => (REVIEWERS as readonly string[]).includes(String(u.role)) && u.id !== inspection.conductor_id && onProject(u, inspection));
  const isAdmin = (u: NotifyUser) => (OVERRIDERS as readonly string[]).includes(String(u.role));
  const others = reviewing.filter(u => !isAdmin(u));
  const groups: Record<Audience, NotifyUser[]> = {
    conductor: person(inspection.conductor_id),
    previous_conductor: args.prevConductorId && args.prevConductorId !== inspection.conductor_id ? person(args.prevConductorId) : [],
    creator: person(inspection.creator_id),
    hse_managers: users.filter(u => u.role === 'HSE_MANAGER' && onProject(u, inspection)),
    reviewers: others.length ? others : reviewing,
  };
  const audiences: NotifyUser[] = [];
  for (const a of NOTIFY[step] ?? []) audiences.push(...groups[a]);

  const kind = kindOf(inspection);
  const ref = inspection.number ?? `${articleCap(KIND_LABEL[kind])} ${KIND_LABEL[kind].toLowerCase()}`;
  const label = inspection.title ? `${ref} (${inspection.title.slice(0, 80)})` : ref;
  const type: NotificationType = step === 'create' || step === 'reassign' ? 'inspection_assigned' : 'system';
  const tail = note && WITH_REASON.includes(step) ? ` Reason: ${note.trim().slice(0, 140)}` : '';
  const title = [inspection.number, KIND_LABEL[kind]].filter(Boolean).join(' · ').slice(0, 200) || KIND_LABEL[kind];

  const seen = new Set<string>();
  const out: NotificationInput[] = [];
  for (const u of audiences) {
    if (u.id === actorId || seen.has(u.id)) continue;
    seen.add(u.id);
    const gone = groups.previous_conductor.some(p => p.id === u.id);
    out.push({
      org_id: inspection.org_id, user_id: u.id, type: gone ? 'system' : type, severity: SEVERITY[step] ?? 'info', title,
      message: gone ? `${label} was reassigned to another conductor.${tail}` : `${label} ${VERB[step]}.${tail}`,
      link_page: 'inspections',
      ...(inspection.id ? { link_id: inspection.id } : {}),
    });
    if (out.length >= MAX_RECIPIENTS) break;
  }
  return out;
}
