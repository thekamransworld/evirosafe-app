// The incident report as a PDF: what the client or an authority is handed. It is built from the report as it is
// stored, and it carries the private injury details ONLY when the person exporting may read them (the caller reads
// them through the database, which decides). The content is worked out first as a plain model (so a test can say
// exactly what is printed, and what is not), then drawn. jsPDF is passed in, so this file has no import of it.

import { INK, MUTED, NAVY, SLATE, WHITE, drawLogo, type JsPdfCtor, type PdfDoc, type RGB } from '../pdfKit';
import { STAGE_LABEL as ACTION_STAGE_LABEL } from '../actions/model';
import { INJURY_TYPES, PRIVATE_DETAIL_KEYS, STAGE_LABEL, STEPS, type Stage } from './model';
import { injuryRows } from './private';

export type InjuryInput =
  | { state: 'ready'; injury: Record<string, string> }
  | { state: 'none' | 'restricted' | 'error' | 'loading' };

export interface IncidentPdfInput {
  /** The report as stored. */
  report: Record<string, any>;
  orgName: string;
  projectName?: string;
  /** For turning a user id into a name when a history entry has none. */
  people?: Array<{ id: string; name: string }>;
  /** The actions raised from this report; leave it out to leave the section out. */
  actions?: Array<{ number?: string; title?: string; status?: string; owner_id?: string; due_date?: string }>;
  /** The private injury document as read for the person exporting. Only "ready" puts details in the file. */
  injury?: InjuryInput;
  generatedBy?: string;
  /** epoch ms: when it is exported. */
  now: number;
  /** Turns a time in milliseconds into text. The default is the computer's own time, as YYYY-MM-DD HH:MM. */
  format?: (ms: number) => string;
}

export type Block =
  | { kind: 'facts'; items: Array<[string, string]> }
  | { kind: 'text'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'table'; cols: Array<{ label: string; w: number }>; rows: string[][]; empty: string };

export interface IncidentPdfModel {
  fileName: string;
  number: string;
  type: string;
  stage: string;
  stageKey: string;
  orgLine: string;
  sections: Array<{ title: string; blocks: Block[] }>;
  /** Things the reader should know about this file (not part of the report). */
  notices: string[];
  /** The file holds personal injury information. */
  confidential: boolean;
  /** How many characters could not be drawn and were shown as "?". */
  replaced: number;
  footer: string;
}

// ─── text that is safe to draw ────────────────────────────────────────────

const DASHES = /[\u2010-\u2015\u2212]/g;
const SQ = /[\u2018\u2019\u201A\u2032]/g;
const DQ = /[\u201C\u201D\u201E\u201F\u2033]/g;

/** Latin text stays as it is; anything the built-in fonts cannot draw becomes "?" and is counted. */
class Ink {
  replaced = 0;
  t(value: unknown, max = 1200): string {
    const s = String(value ?? '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(DASHES, '-').replace(SQ, "'").replace(DQ, '"')
      .replace(/\u2026/g, '...').replace(/[\u00A0\u2009\u202F]/g, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max);
    let out = '';
    for (const ch of s) {
      if (ch === '\n') out += '\n';
      else if (ch.charCodeAt(0) > 0xff) { out += '?'; this.replaced++; } else out += ch;
    }
    return out;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
const localStamp = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** A time from whatever the database or a person left: milliseconds, an ISO string, or a Firestore timestamp. */
export function msOf(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t; }
  const o = v as { toMillis?: () => number; seconds?: number; nanoseconds?: number };
  if (typeof o.toMillis === 'function') { try { const n = o.toMillis(); return Number.isFinite(n) ? n : null; } catch { return null; } }
  if (typeof o.seconds === 'number') return o.seconds * 1000 + Math.floor((o.nanoseconds ?? 0) / 1e6);
  return null;
}

const humanize = (k: string) => { const s = k.replace(/_/g, ' ').trim(); return s ? s[0].toUpperCase() + s.slice(1) : s; };
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function incidentPdfFileName(report: { number?: string; id?: string }): string {
  const safe = String(report.number || report.id || 'incident').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'incident';
  return `EviroSafe-${safe}.pdf`;
}

// ─── the content ──────────────────────────────────────────────────────────

export function buildIncidentPdfModel(input: IncidentPdfInput): IncidentPdfModel {
  const { report: r, now } = input;
  const ink = new Ink();
  const t = (v: unknown, max?: number) => ink.t(v, max);
  const fmt = input.format ?? localStamp;
  const when = (v: unknown) => { const ms = msOf(v); return ms === null ? '' : fmt(ms); };
  const nameOf = (id?: unknown) => (id ? (input.people?.find(p => p.id === id)?.name || String(id)) : '');
  const stageKey = String(r.status ?? '');
  const stage = (STAGE_LABEL as Record<string, string>)[stageKey] ?? (stageKey || 'Unknown');
  const stageLabel = (s?: unknown) => (STAGE_LABEL as Record<string, string>)[String(s)] ?? String(s ?? '');
  const number = r.number ? String(r.number) : '';
  const history: any[] = Array.isArray(r.history) ? r.history : [];
  const sections: IncidentPdfModel['sections'] = [];
  const notices: string[] = [];
  let confidential = false;

  if (!number) notices.push('This report was made before incident numbers were introduced.');

  // ── summary ──
  const first = history[0];
  const occurred = typeof r.occurred_at === 'string'
    ? (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(r.occurred_at) ? r.occurred_at.slice(0, 16).replace('T', ' ') : t(r.occurred_at))
    : when(r.occurred_at);
  const loc = isMap(r.location) ? [r.location.text, r.location.specific_area].filter(x => typeof x === 'string' && x.trim()).join(' - ') : typeof r.location === 'string' ? r.location : '';
  const triage = isMap(r.triage) ? r.triage : null;
  const classification = String(r.classification || triage?.classification || '');
  const severity = triage && triage.actual_severity !== undefined ? `Actual ${triage.actual_severity} / potential ${triage.potential_severity} (scale 1 to 5)` : '';
  sections.push({
    title: 'Summary',
    blocks: [{
      kind: 'facts',
      items: ([
        ['Report number', number || 'Not numbered (older report)'],
        ['Type', t(r.type)],
        ['Stage', t(stage)],
        ['Project', t(input.projectName ?? '')],
        ['Occurred', occurred],
        ['Reported', when(r.reported_at) || when(first?.timestamp)],
        ['Reported by', t(nameOf(r.reporter_id) || first?.user_name || '')],
        ['Location', t(loc)],
        ['Classification', classification && classification !== 'To Be Determined' ? t(classification) : ''],
        ['Severity', t(severity)],
        ['Investigator', t(nameOf(r.investigator_id))],
        ['Root cause', t(r.root_cause ?? '')],
      ] as Array<[string, string]>).filter(([, v]) => v !== ''),
    }],
  });

  // ── what happened ──
  const happened: Block[] = [];
  const para = (label: string, v: unknown, max = 8000) => { const s = t(v, max); if (s) happened.push({ kind: 'note', text: label }, { kind: 'text', text: s }); };
  para('What happened', r.description);
  para('Immediate actions taken', r.immediate_actions);
  para('Conditions at the time', r.conditions);
  if (isMap(r.risk_pre_control) && r.risk_pre_control.severity !== undefined) {
    const lk = r.risk_pre_control.likelihood;
    happened.push({ kind: 'note', text: 'Risk before controls' }, { kind: 'text', text: t(`Severity ${r.risk_pre_control.severity}${lk !== undefined && lk !== null ? ` x likelihood ${lk}` : ''}`, 80) });
  }
  if (happened.length) sections.push({ title: 'The event', blocks: happened });

  // ── injury details: only for someone who may read them ──
  const details = isMap(r.details) ? r.details : {};
  const isInjuryType = INJURY_TYPES.includes(String(r.type));
  const inj = input.injury;
  const rows = inj?.state === 'ready' ? injuryRows(inj.injury) : injuryRows(details);
  if (rows.length) {
    confidential = true;
    sections.push({ title: 'Injury details', blocks: [{ kind: 'facts', items: rows.map(x => [x.label, t(x.value, 500)] as [string, string]) }] });
  } else if (isInjuryType && inj?.state === 'restricted') {
    sections.push({ title: 'Injury details', blocks: [{ kind: 'note', text: 'Injury details are restricted to HSE staff, the reporter and the investigator, and are not in this file.' }] });
  } else if (isInjuryType && inj?.state === 'error') {
    sections.push({ title: 'Injury details', blocks: [{ kind: 'note', text: 'Injury details could not be loaded, so they are not in this file. Export again to retry.' }] });
  }

  // ── other details (never the injury fields) ──
  const detailItems: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(details)) {
    if ((PRIVATE_DETAIL_KEYS as readonly string[]).includes(k)) continue;
    let s = '';
    if (typeof v === 'string') s = t(v, 600);
    else if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
    else if (typeof v === 'boolean') s = v ? 'Yes' : 'No';
    else if (Array.isArray(v) && v.every(x => typeof x === 'string')) s = t(v.join(', '), 600);
    if (s) detailItems.push([t(humanize(k), 60), s]);
    if (detailItems.length >= 40) break;
  }
  if (detailItems.length) sections.push({ title: 'Further details', blocks: [{ kind: 'facts', items: detailItems }] });

  // ── the records ──
  if (triage) {
    sections.push({
      title: 'Triage',
      blocks: [{
        kind: 'facts', items: ([
          ['Classification', t(triage.classification ?? '')],
          ['Severity', t(severity)],
          ['Root-cause analysis required', triage.rca_required === true ? 'Yes' : triage.rca_required === false ? 'No' : ''],
          ['Recorded by', t(nameOf(triage.by))],
          ['Recorded', when(triage.at)],
        ] as Array<[string, string]>).filter(([, v]) => v !== ''),
      }],
    });
  }
  if (isMap(r.investigation)) {
    const inv = r.investigation;
    const blocks: Block[] = [];
    if (inv.summary) blocks.push({ kind: 'text', text: t(inv.summary, 4000) });
    blocks.push({
      kind: 'facts', items: ([
        ['Root cause', t(r.root_cause ?? '')],
        ['Root-cause analysis', t(inv.rca_id ?? '')],
        ['Recorded by', t(nameOf(inv.by))],
        ['Recorded', when(inv.at)],
      ] as Array<[string, string]>).filter(([, v]) => v !== ''),
    });
    sections.push({ title: 'Investigation', blocks });
  }
  if (isMap(r.closure)) {
    const c = r.closure;
    const blocks: Block[] = [];
    if (c.note) blocks.push({ kind: 'text', text: t(c.note, 1000) });
    blocks.push({ kind: 'facts', items: ([['Closed by', t(nameOf(c.by))], ['Closed', when(c.at)]] as Array<[string, string]>).filter(([, v]) => v !== '') });
    sections.push({ title: 'Closure', blocks });
  }

  // ── actions ──
  if (input.actions) {
    sections.push({
      title: 'Corrective and preventive actions',
      blocks: [{
        kind: 'table',
        cols: [{ label: 'No.', w: 24 }, { label: 'Action', w: 76 }, { label: 'Owner', w: 34 }, { label: 'Due', w: 22 }, { label: 'Status', w: 26 }],
        rows: input.actions.map(a => [t(a.number ?? '', 30), t(a.title ?? '', 300), t(nameOf(a.owner_id), 60), t(a.due_date ?? '', 20), t((ACTION_STAGE_LABEL as Record<string, string>)[String(a.status)] ?? String(a.status ?? ''), 30)]),
        empty: 'No actions are linked to this report.',
      }],
    });
  }

  // ── history ──
  const HIST_COLS = [{ label: 'When', w: 27 }, { label: 'Who', w: 38 }, { label: 'Step', w: 38 }, { label: 'Stage', w: 34 }, { label: 'Note', w: 45 }];
  if (history.length) {
    const rowsH = history.map((e: any) => {
      const action = String(e.action ?? '');
      const step = action === 'create' ? (e.stage === 'draft' ? 'Started as a draft' : 'Reported') : action === 'upgrade' ? 'Upgraded from the old system' : ((STEPS as Record<string, { label: string }>)[action]?.label ?? humanize(action));
      const from = stageLabel(e.from), to = stageLabel(e.stage);
      const stageText = from && to && from !== to ? `${from} > ${to}` : to;
      const bits: string[] = [];
      if (e.note) bits.push(String(e.note));
      if (e.override === true) bits.push(`OVERRIDE${e.justification ? `: ${e.justification}` : ''}`);
      if (isMap(e.changes)) for (const [k, v] of Object.entries(e.changes)) if (isMap(v)) bits.push(`${k.replace(/_/g, ' ')}: ${/id$/.test(k) ? nameOf(v.from) || '-' : String(v.from ?? '-')} > ${/id$/.test(k) ? nameOf(v.to) || '-' : String(v.to ?? '-')}`);
      const who = String(e.user_name || nameOf(e.user_id) || e.user_id || '');
      return [when(e.timestamp), t(`${who}${e.role ? ` (${String(e.role).replace(/_/g, ' ').toLowerCase()})` : ''}`, 80), t(step, 60), t(stageText, 60), t(bits.join(' | '), 500)];
    });
    sections.push({ title: 'Workflow history', blocks: [{ kind: 'table', cols: HIST_COLS, rows: rowsH, empty: '' }] });
  } else if (Array.isArray(r.audit_trail) && r.audit_trail.length) {
    // an older report: the activity it recorded before the workflow history existed
    const rowsA = r.audit_trail.map((e: any) => [when(e.timestamp), t(nameOf(e.user_id) || e.user_id || '', 80), t(e.action ?? '', 60), '', '']);
    sections.push({ title: 'Activity recorded', blocks: [{ kind: 'table', cols: HIST_COLS, rows: rowsA, empty: '' }] });
  }

  // ── acknowledgements and evidence ──
  const acks: any[] = Array.isArray(r.acknowledgements) ? r.acknowledgements : [];
  if (acks.length) {
    sections.push({ title: 'Acknowledged by', blocks: [{ kind: 'text', text: acks.map(a => `${t(nameOf(a.user_id) || a.user_id || '', 80)}${when(a.acknowledged_at) ? ` (${when(a.acknowledged_at)})` : ''}`).join('; ') }] });
  }
  const evidence = Array.isArray(r.evidence_urls) ? r.evidence_urls.length : 0;
  if (evidence > 0) sections.push({ title: 'Evidence', blocks: [{ kind: 'text', text: `${evidence} file${evidence === 1 ? ' is' : 's are'} attached to this report in the app (not reproduced here).` }] });

  if (ink.replaced > 0) notices.push(`${ink.replaced} character${ink.replaced === 1 ? '' : 's'} in a script this PDF cannot show (such as Arabic) appear as "?". The full text is in the app.`);

  const footer = `${number || 'Incident report'}  ·  Exported ${fmt(now)}${input.generatedBy ? ` by ${t(input.generatedBy, 60)}` : ''}`;
  return {
    fileName: incidentPdfFileName(r),
    number, type: t(r.type), stage, stageKey, orgLine: t(`${input.orgName}${input.projectName ? ` · ${input.projectName}` : ''}`, 90),
    sections, notices, confidential, replaced: ink.replaced, footer,
  };
}

// ─── drawing ──────────────────────────────────────────────────────────────

const W = 210;
const MX = 14;
const CW = W - 2 * MX;
const BODY_BOTTOM = 276;
const BAND: RGB = [30, 39, 97];
const STAGE_COLOR: Record<string, RGB> = { closed: [4, 120, 87], cancelled: [185, 28, 28], draft: [100, 116, 139] };

class Layout {
  y = 0;
  constructor(public doc: PdfDoc, private continued: string) {}
  newPage() {
    this.doc.addPage();
    this.doc.setFont('helvetica', 'bold'); this.doc.setFontSize(8); this.doc.setTextColor(...SLATE);
    this.doc.text(this.continued, MX, 14);
    this.doc.setDrawColor(...NAVY); this.doc.setLineWidth(0.4); this.doc.line(MX, 16, W - MX, 16);
    this.y = 22;
  }
  need(h: number) { if (this.y + h > BODY_BOTTOM) this.newPage(); }
  heading(title: string) {
    this.need(16); this.y += 3;
    this.doc.setFillColor(...NAVY); this.doc.rect(MX, this.y, CW, 6.2, 'F');
    this.doc.setFont('helvetica', 'bold'); this.doc.setFontSize(8.6); this.doc.setTextColor(...WHITE);
    this.doc.text(title.toUpperCase(), MX + 2.5, this.y + 4.3);
    this.y += 9;
  }
  note(text: string, color: RGB = MUTED, size = 7.6) {
    this.doc.setFont('helvetica', 'italic'); this.doc.setFontSize(size); this.doc.setTextColor(...color);
    const lines: string[] = this.doc.splitTextToSize(text, CW);
    this.need(lines.length * 3.5 + 1.5);
    lines.forEach((l, i) => this.doc.text(l, MX, this.y + 3 + i * 3.5));
    this.y += lines.length * 3.5 + 2;
  }
  paragraph(text: string, size = 8.8) {
    this.doc.setFont('helvetica', 'normal'); this.doc.setFontSize(size); this.doc.setTextColor(...INK);
    const lines: string[] = this.doc.splitTextToSize(text || '-', CW);
    for (const l of lines) { this.need(4.4); this.doc.text(l, MX, this.y + 3.2); this.y += 4.2; }
    this.y += 1.5;
  }
  facts(items: Array<[string, string]>) {
    const colW = CW / 2;
    for (let i = 0; i < items.length; i += 2) {
      const row = items.slice(i, i + 2);
      this.doc.setFont('helvetica', 'normal'); this.doc.setFontSize(8.4);
      const lines = row.map(([, v]) => this.doc.splitTextToSize(v || '-', colW - 6) as string[]);
      const h = Math.max(...lines.map(l => l.length)) * 4 + 5.5;
      this.need(h);
      row.forEach(([label], k) => {
        const x = MX + k * colW;
        this.doc.setFont('helvetica', 'bold'); this.doc.setFontSize(6.3); this.doc.setTextColor(...MUTED);
        this.doc.text(label.toUpperCase(), x, this.y + 3);
        this.doc.setFont('helvetica', 'normal'); this.doc.setFontSize(8.4); this.doc.setTextColor(...INK);
        lines[k].forEach((l, j) => this.doc.text(l, x, this.y + 7.2 + j * 4));
      });
      this.doc.setDrawColor(226, 232, 240); this.doc.setLineWidth(0.15); this.doc.line(MX, this.y + h - 0.6, W - MX, this.y + h - 0.6);
      this.y += h;
    }
    this.y += 1;
  }
  table(cols: Array<{ label: string; w: number }>, rows: string[][], empty: string) {
    const drawHeader = () => {
      this.doc.setFillColor(238, 241, 248); this.doc.rect(MX, this.y, CW, 5.6, 'F');
      this.doc.setFont('helvetica', 'bold'); this.doc.setFontSize(6.6); this.doc.setTextColor(...SLATE);
      let x = MX;
      for (const c of cols) { this.doc.text(c.label.toUpperCase(), x + 1.5, this.y + 3.9); x += c.w; }
      this.y += 5.6;
    };
    if (rows.length === 0) { this.note(empty); return; }
    this.need(14);
    drawHeader();
    rows.forEach((row, ri) => {
      this.doc.setFont('helvetica', 'normal'); this.doc.setFontSize(7.6);
      const cells = row.map((v, i) => this.doc.splitTextToSize(v || '-', cols[i].w - 3) as string[]);
      const h = Math.max(...cells.map(c => c.length)) * 3.5 + 2.6;
      if (this.y + h > BODY_BOTTOM) { this.newPage(); drawHeader(); }
      if (ri % 2 === 1) { this.doc.setFillColor(248, 249, 252); this.doc.rect(MX, this.y, CW, h, 'F'); }
      this.doc.setTextColor(...INK);
      let x = MX;
      cells.forEach((lines, i) => { lines.forEach((l, j) => this.doc.text(l, x + 1.5, this.y + 3.7 + j * 3.5)); x += cols[i].w; });
      this.doc.setDrawColor(226, 232, 240); this.doc.setLineWidth(0.12); this.doc.line(MX, this.y + h, W - MX, this.y + h);
      this.y += h;
    });
    this.y += 2;
  }
}

/** Draws the model. */
export function renderIncidentPdf(JsPdf: JsPdfCtor, model: IncidentPdfModel): PdfDoc {
  const doc = new JsPdf({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  doc.setProperties({ title: `Incident report ${model.number}`.trim(), subject: model.type, author: 'EviroSafe' });
  const L = new Layout(doc, `${model.number || 'Incident report'} · ${model.type} (continued)`);

  // header band
  doc.setFillColor(...BAND); doc.rect(0, 0, W, 38, 'F');
  doc.setFillColor(...WHITE); doc.roundedRect(MX - 1, 5, 28, 28, 2, 2, 'F');
  drawLogo(doc, MX + 2, 9.5, 18);
  doc.setFont('helvetica', 'bold'); doc.setTextColor(...WHITE); doc.setFontSize(8);
  doc.text('INCIDENT REPORT', MX + 33, 12);
  doc.setFontSize(21); doc.text(model.number || 'OLDER REPORT', MX + 33, 22);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10.5); doc.text(model.type, MX + 33, 29);
  doc.setFontSize(8); doc.text(model.orgLine, MX + 33, 34.5);

  // stage line and notices
  L.y = 44;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...(STAGE_COLOR[model.stageKey] ?? NAVY));
  doc.text(`STAGE: ${model.stage.toUpperCase()}`, MX, L.y + 4);
  L.y += 8;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7.6); doc.setTextColor(...SLATE);
  const sub = doc.splitTextToSize('A printed copy can be out of date: the report in the app is the record.', CW) as string[];
  sub.forEach((l, i) => doc.text(l, MX, L.y + 3 + i * 3.5)); L.y += sub.length * 3.5 + 2;
  for (const n of model.notices) L.note(n, [180, 83, 9]);

  for (const s of model.sections) {
    L.heading(s.title);
    for (const b of s.blocks) {
      if (b.kind === 'facts') L.facts(b.items);
      else if (b.kind === 'text') L.paragraph(b.text);
      else if (b.kind === 'note') L.note(b.text);
      else L.table(b.cols, b.rows, b.empty);
    }
  }

  // every page: the footer, with its page number
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setDrawColor(...NAVY); doc.setLineWidth(0.3); doc.line(MX, 283, W - MX, 283);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...MUTED);
    doc.text(model.footer, MX, 288);
    doc.text(`Page ${i} of ${pages}`, W - MX, 288, { align: 'right' });
    if (model.confidential) { doc.setFont('helvetica', 'bold'); doc.setTextColor(185, 28, 28); doc.text('CONFIDENTIAL: contains personal injury information', MX, 292.5); }
  }
  return doc;
}

export function buildIncidentPdf(JsPdf: JsPdfCtor, input: IncidentPdfInput): { doc: PdfDoc; model: IncidentPdfModel } {
  const model = buildIncidentPdfModel(input);
  return { doc: renderIncidentPdf(JsPdf, model), model };
}

/** Builds the PDF and downloads it. Returns the model, whose notices the screen can pass on to the person. */
export async function downloadIncidentPdf(input: IncidentPdfInput): Promise<IncidentPdfModel> {
  const { jsPDF } = await import('jspdf');
  const { doc, model } = buildIncidentPdf(jsPDF as unknown as JsPdfCtor, input);
  doc.save(model.fileName);
  return model;
}
