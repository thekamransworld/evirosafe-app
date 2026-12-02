// Builds the INCIDENTS section of firestore.rules (the `reports` collection) from src/lib/incidents/model.ts.
//
// The table that drives the buttons in the app (who may do what, from which stage, to which stage, and who may NOT
// do it: you cannot triage or close your own report) is turned into rules here, so the client and the database
// cannot disagree. Pure functions only: no file access, so the tests can call this directly.

const q = s => `'${s}'`;
const L = a => `[${a.map(q).join(', ')}]`;

export function buildIncidentsRules(m) {
  const steps = Object.values(m.STEPS);
  const reasonSteps = steps.filter(d => d.reason);

  // ── fields a step may change, one by one ────────────────────────────────
  const fieldRule = k => {
    const s = m.FIELD_SPECS[k];
    if (s.kind === 'id') return `after.${k} is string && after.${k}.size() > 0 && after.${k}.size() <= ${m.MAX.id}`;
    if (s.kind === 'enum') return `after.${k} in ${L(s.values)}`;
    throw new Error(`Unknown field spec kind for ${k}: ${s.kind}`);
  };

  // ── the signed records ──────────────────────────────────────────────────
  const recordRule = d => {
    const rec = d.record;
    const fields = m.RECORD_FIELDS[rec];
    const keys = ['by', 'at', ...Object.keys(fields)];
    const p = [
      `after.${rec} is map`,
      `after.${rec}.keys().hasOnly(${L(keys)})`,
      `after.${rec}.by == me.docId`,
      `after.${rec}.at == request.time`,
    ];
    for (const [k, f] of Object.entries(fields)) {
      const ref = `after.${rec}.${k}`;
      if (f.kind === 'enum') p.push(`${ref} in ${L(f.values)}`);
      else if (f.kind === 'int') p.push(`${ref} is int && ${ref} >= ${f.min} && ${ref} <= ${f.max}`);
      else if (f.kind === 'bool') p.push(`${ref} is bool`);
      else if (f.kind === 'text') p.push(`${ref} is string && ${ref} == last.get('note', '')`);
      else if (f.kind === 'id') p.push(f.optional
        ? `(!('${k}' in after.${rec}) || (${ref} is string && ${ref}.size() > 0 && ${ref}.size() <= ${m.MAX.id}))`
        : `${ref} is string && ${ref}.size() > 0 && ${ref}.size() <= ${m.MAX.id}`);
    }
    if (rec === 'triage') {
      p.push(
        `after.triage.classification != 'To Be Determined'`,
        `after.triage.potential_severity >= after.triage.actual_severity`,
        `after.triage.rca_required == (after.triage.actual_severity >= ${m.RCA_SEVERITY_THRESHOLD} || after.triage.potential_severity >= ${m.RCA_SEVERITY_THRESHOLD} || after.triage.classification in ${L(m.RCA_CLASSIFICATIONS)})`,
        `after.classification == after.triage.classification`,
      );
    }
    if (rec === 'investigation') {
      // when triage said a root-cause analysis is required, the investigation must name it
      p.push(`(!before.get('triage', {}).get('rca_required', false) || ('rca_id' in after.investigation && after.investigation.rca_id.size() > 0))`);
    }
    return p.join('\n            && ');
  };

  const appendRule = ap => {
    const f = ap.field;
    const prev = `before.get('${f}', [])`;
    return [
      `after.${f} is list`,
      `after.${f}.size() == ${prev}.size() + 1`,
      `after.${f}[0:${prev}.size()] == ${prev}`,
      `after.${f}[after.${f}.size() - 1].keys().hasOnly(${L(ap.keys)})`,
      `after.${f}[after.${f}.size() - 1].user_id == me.docId`,
      `after.${f}[after.${f}.size() - 1].acknowledged_at is string`,
    ].join('\n            && ');
  };

  const clause = d => {
    const p = [];
    p.push(d.from.length === 1 ? `before.status == ${q(d.from[0])}` : `before.status in ${L(d.from)}`);
    p.push(d.to === 'SAME' ? 'after.status == before.status' : `after.status == ${q(d.to)}`);
    p.push(`me.role in ${L(d.roles)}`);
    if (d.onlyTypes) p.push(`before.type in ${L(d.onlyTypes)}`);
    if (d.exceptTypes) p.push(`!(before.type in ${L(d.exceptTypes)})`);
    if (d.actor === 'reporter') p.push('(reporter || ovr)');
    else if (d.actor === 'reviewer') p.push('(!reporter || ovr)');
    else if (d.actor === 'investigator') p.push('investigator');
    else if (d.actor === 'closer') p.push('((!reporter && !recorder) || ovr)');
    p.push(`changed.hasOnly(${L([...m.COMMON_TRANSITION_KEYS, ...d.writes])})`);
    if (d.requiredWrites?.length) p.push(`changed.hasAny(${L(d.requiredWrites)})`);
    for (const k of d.writes.filter(k => m.FIELD_SPECS[k])) p.push(`(!changed.hasAny([${q(k)}]) || (${fieldRule(k)}))`);
    if (d.record) p.push(recordRule(d));
    if (d.append) p.push(appendRule(d.append));
    return `a == ${q(d.id)}\n        ? (${p.join('\n            && ')})`;
  };
  const transitionChain = steps.map(clause).join('\n        : ') + '\n        : false';

  // minimum note length: the default, or the step's own
  const minNote = (() => {
    const custom = reasonSteps.filter(d => d.minNote && d.minNote !== m.MIN_REASON_CHARS);
    return custom.map(d => `last.action == ${q(d.id)} ? ${d.minNote}`).join(' : ') + (custom.length ? ' : ' : '') + String(m.MIN_REASON_CHARS);
  })();
  const noteRule = `(!(last.action in ${L(reasonSteps.map(d => d.id))})
            || (last.get('note', '') is string && last.get('note', '').size() >= (${minNote})))`;

  const optionalStrings = m.OPTIONAL_STRINGS.map(k => `&& (!(${q(k)} in d) || (d.${k} is string && d.${k}.size() <= ${m.MAX.description}))`).join('\n        ');
  const optionalBools = m.OPTIONAL_BOOLS.map(k => `&& (!(${q(k)} in d) || d.${k} is bool)`).join('\n        ');
  const mapKeys = m.MAP_KEYS.map(k => `&& (!(${q(k)} in d) || d.${k} is map)`).join('\n        ');
  const listKeys = [
    ...m.LIST_KEYS.map(k => `&& (!(${q(k)} in d) || (d.${k} is list && d.${k}.size() <= ${m.MAX.list}))`),
    ...m.PLAIN_LIST_KEYS.map(k => `&& (!(${q(k)} in d) || d.${k} is list)`),
  ].join('\n        ');

  const injuryValues = m.PRIVATE_DETAIL_KEYS
    .map(k => `&& (!('${k}' in d.injury) || (d.injury.${k} is string && d.injury.${k}.size() <= ${m.MAX.injury}))`)
    .join('\n        ');

  const functions = `
    function incLast(d) { return d.history[d.history.size() - 1]; }

    // The history grows by exactly one entry, earlier entries are never touched, and the new entry names the
    // person actually making the request and the transition really made. A step that needs a note carries it.
    // An override flag needs an approver and a written justification (a segregation override also needs an
    // administrator: see incTransitionOk).
    function incLogAppendOk(me, before, after) {
      let prev = before.history;
      let entries = after.history;
      let last = entries[entries.size() - 1];
      return entries is list
        && entries.size() == prev.size() + 1
        && entries[0:prev.size()] == prev
        && last.keys().hasOnly(${L(m.HISTORY_KEYS)})
        && last.user_id == me.docId
        && last.role == me.role
        && last.from == before.status
        && last.stage == after.status
        && last.action is string
        && last.timestamp is string
        && (last.get('override', false) != true
            || (isApprover(me)
                && last.get('justification', '') is string
                && last.get('justification', '').size() >= ${m.MIN_JUSTIFICATION_CHARS}))
        && ${noteRule};
    }

    // Only the new stage's timestamp may change, and it must be server time. A step that leaves the stage alone
    // (a note, an acknowledgement) leaves every timestamp alone.
    function incStageTimesOk(before, after) {
      let times = after.stage_times;
      return times is map
        && (after.status == before.status
            ? times == before.stage_times
            : (times[after.status] == request.time
               && times.diff(before.stage_times).affectedKeys().hasOnly([after.status])));
    }

    // Which step this is, who may do it (role and segregation of duties), and exactly which fields it may touch
    // and what it must record. Generated from STEPS in model.ts.
    function incTransitionOk(me, before, after) {
      let last = incLast(after);
      let a = last.action;
      let reporter = me.docId == before.get('reporter_id', '');
      let recorder = me.docId == before.get('investigation', {}).get('by', '');
      let investigator = me.docId == before.get('investigator_id', '') || isApprover(me);
      let ovr = last.get('override', false) == true && isOverrider(me);
      let changed = after.diff(before).affectedKeys();
      return ${transitionChain};
    }

    function incTransitionUpdate(me, before, after) {
      return after.last_transition_at == request.time
        && after.updated_at == request.time
        && incTransitionOk(me, before, after)
        && incLogAppendOk(me, before, after)
        && incStageTimesOk(before, after);
    }

    // Reports made before the new system have no number. They are read-only, except that an administrator can
    // upgrade one IN PLACE once: only the new fields are added, nothing that was there changes.
    function incUpgradeOk(me, before, after) {
      return me.role in ${L(m.UPGRADE_ROLES)}
        && inScope(me, before)
        && before.status in ${L(m.STAGES)}
        && after.diff(before).affectedKeys().hasOnly(${L(m.UPGRADE_KEYS)})
        && after.upgraded == true
        && after.report_year == request.time.year()
        && after.number is string
        && after.number.matches('${m.COUNTER.prefix}-' + string(after.report_year) + '-[0-9]{4,}')
        && after.history is list && after.history.size() == 1
        && after.history[0].keys().hasOnly(${L(m.HISTORY_KEYS)})
        && after.history[0].action == 'upgrade'
        && after.history[0].user_id == me.docId
        && after.history[0].role == me.role
        && after.history[0].stage == before.status && after.history[0].from == before.status
        && after.last_transition_at == request.time
        && after.updated_at == request.time
        && after.stage_times.keys().hasOnly([before.status])
        && after.stage_times[before.status] == request.time
        && counterBumped('inc', before.org_id, after.report_year);
    }

    function incUpdateOk(before, after) {
      let me = myPointer();
      return !('number' in before)
        ? incUpgradeOk(me, before, after)
        : (isStaff(me)
            && inScope(me, before)
            && after.history != before.history
            && incTransitionUpdate(me, before, after));
    }

    // A new report is draft or submitted, made by the person creating it, numbered by consuming the next counter
    // value in the same transaction, with a server-stamped start and a one-entry history.
    function incCreateOk(d) {
      let me = myPointer();
      return isStaff(me)
        && inScope(me, d)
        && d.keys().hasOnly(${L(m.CREATE_KEYS)})
        && d.keys().hasAll(${L(m.CREATE_REQUIRED)})
        && d.status in ${L(m.CREATE_STAGES)}
        && d.type in ${L(m.REPORT_TYPES)}
        && d.project_id is string && d.project_id.size() > 0
        && d.reporter_id == me.docId
        && d.creator_id == me.docId
        && d.description is string && d.description.size() <= ${m.MAX.description}
        && (d.description.size() > 0 || d.type in ${L(m.NON_INCIDENT_TYPES)})
        && d.occurred_at is string && d.occurred_at.size() > 0 && d.occurred_at.size() <= 40
        && d.location is map && d.details is map
        && !d.details.keys().hasAny(${L(m.PRIVATE_DETAIL_KEYS)})
        ${mapKeys}
        ${listKeys}
        ${optionalStrings}
        ${optionalBools}
        && (!('classification' in d) || d.classification in ${L(m.CLASSIFICATIONS)})
        && (!('root_cause' in d) || d.root_cause in ${L(m.ROOT_CAUSES)})
        && d.get('capa', []) == []
        && d.get('acknowledgements', []) == []
        && d.report_year is int
        && d.report_year >= request.time.year() - 1 && d.report_year <= request.time.year() + 1
        && d.number is string
        && d.number.matches('${m.COUNTER.prefix}-' + string(d.report_year) + '-[0-9]{4,}')
        && d.history is list && d.history.size() == 1
        && d.history[0].keys().hasOnly(${L(m.HISTORY_KEYS)})
        && d.history[0].action == 'create'
        && d.history[0].user_id == me.docId
        && d.history[0].role == me.role
        && d.history[0].stage == d.status && d.history[0].from == d.status
        && d.last_transition_at == request.time
        && d.updated_at == request.time
        && d.stage_times.keys().hasOnly([d.status])
        && d.stage_times[d.status] == request.time
        && counterBumped('inc', d.org_id, d.report_year);
    }

    // A submitted report is never deleted: it is cancelled with a reason. Only the person who started a report
    // can delete it, and only while it is still a draft. An old, unnumbered report may be deleted by an
    // administrator.
    function incDeleteOk(data) {
      let me = myPointer();
      return inScope(me, data)
        && ('number' in data
            ? (isStaff(me) && data.status in ${L(m.DELETE_STAGES)} && data.get('creator_id', '') == me.docId)
            : me.role in ${L(m.OVERRIDERS)});
    }

    // Personal injury details are kept in a document of their own, with the same id as the report. It is created
    // together with a NEW report (the same batch) by its reporter, and is never changed afterwards. Only HSE staff,
    // the reporter and the investigator of that report can read it.
    function incPrivReadOk(docId) {
      let me = myPointer();
      let parent = get(/databases/$(database)/documents/reports/$(docId)).data;
      return isStaff(me)
        && inScope(me, parent)
        && (me.role in ${L(m.PRIVATE_READER_ROLES)}
            || parent.get('reporter_id', '') == me.docId
            || parent.get('investigator_id', '') == me.docId);
    }

    function incPrivCreateOk(docId, d) {
      let me = myPointer();
      let parent = getAfter(/databases/$(database)/documents/reports/$(docId)).data;
      return isStaff(me)
        && !exists(/databases/$(database)/documents/reports/$(docId))
        && d.keys().hasOnly(${L(m.PRIVATE_DOC_KEYS)})
        && d.keys().hasAll(${L(m.PRIVATE_DOC_KEYS)})
        && d.report_id == docId
        && d.org_id == parent.org_id
        && d.project_id == parent.project_id
        && d.reporter_id == me.docId
        && parent.reporter_id == me.docId
        && d.injury is map
        && d.injury.keys().size() > 0
        && d.injury.keys().hasOnly(${L(m.PRIVATE_DETAIL_KEYS)})
        ${injuryValues};
    }

    // Deleted only with its draft report (or once the report is gone), never on its own while the report stands.
    function incPrivDeleteOk(docId, data) {
      let me = myPointer();
      return isStaff(me)
        && inScope(me, data)
        && (!exists(/databases/$(database)/documents/reports/$(docId))
            || (get(/databases/$(database)/documents/reports/$(docId)).data.status in ${L(m.DELETE_STAGES)}
                && get(/databases/$(database)/documents/reports/$(docId)).data.get('creator_id', '') == me.docId));
    }`;

  const matches = [{
    path: '/reports/{docId}',
    allows: [
      { ops: ['read'], expr: 'isAccessible(resource.data)' },
      { ops: ['create'], expr: 'incCreateOk(request.resource.data)' },
      { ops: ['update'], expr: 'incUpdateOk(resource.data, request.resource.data)' },
      { ops: ['delete'], expr: 'incDeleteOk(resource.data)' },
    ],
  }, {
    path: `/${m.PRIVATE_COLLECTION}/{docId}`,
    allows: [
      { ops: ['read'], expr: 'incPrivReadOk(docId)' },
      { ops: ['create'], expr: 'incPrivCreateOk(docId, request.resource.data)' },
      { ops: ['delete'], expr: 'incPrivDeleteOk(docId, resource.data)' },
    ],
  }];

  const START = '    // >>> INCIDENTS: generated by scripts/gen-rules.mjs from src/lib/incidents/model.ts. Do not edit by hand.';
  const END = '    // <<< INCIDENTS';
  const header = `${START}
    // Regenerate with: npm run gen:rules      Verify in CI with: npm run check:rules
    //
    // ENFORCED HERE   who may report and who may do each step (role; you cannot triage, take for review or close
    //                 your own report; the person who recorded the investigation cannot close it); the signed
    //                 triage / investigation / closure records stamped with server time; an append-only history;
    //                 server-stamped times; numbers from the yearly counter; no deletion of a submitted report;
    //                 acknowledgements added one at a time, by the person acknowledging; the one-off upgrade of
    //                 old reports by administrators; personal injury details kept in a separate document that
    //                 only HSE staff, the reporter and the investigator can read (made with the report, never
    //                 changed, and never carried in the report itself).
    // NOT ENFORCED    that every linked action is closed before an incident closes (a rule cannot query other
    //                 documents; the screen blocks it and an approver can pass it in writing), that the
    //                 investigator is a real person of the organisation, that a root-cause analysis record
    //                 exists (only that one is named), and the contents of the free-text fields beyond length.
    //                 Reports made before the injury details were separated still carry them inside the report,
    //                 readable by everyone who can read it, until a one-off script moves them.
`;
  const matchText = matches.map(mt => {
    const lines = [`    match ${mt.path} {`];
    for (const a of mt.allows) lines.push(`      allow ${a.ops.join(', ')}: if ${a.expr};`);
    lines.push('    }');
    return lines.join('\n');
  }).join('\n\n');

  const text = `${header}${functions}\n\n${matchText}\n${END}`;
  return { functions, matches, text };
}
