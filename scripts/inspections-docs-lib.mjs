// Builds docs/INSPECTIONS_SYSTEM.md from the model (src/lib/inspections/model.ts), so the documentation cannot
// disagree with what the code does. Pure: no file access.

const cell = s => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const names = a => a.map(x => `\`${x}\``).join(', ');
const roleList = roles => (roles.length ? roles.map(r => r.replace(/_/g, ' ').toLowerCase()).join(', ') : 'nobody');
const stageLabel = (m, s) => m.STAGE_LABEL[s];

const WHO = {
  any: 'anyone with an allowed role',
  conductor: 'the assigned conductor',
  reviewer: 'anyone with an allowed role EXCEPT the conductor',
};

export function buildInspectionsDoc(m) {
  const steps = Object.values(m.STEPS);
  const out = [];
  const p = (...l) => out.push(...l);
  const kindsOf = d => m.KINDS.filter(k => m.stepAppliesToKind(d, k));
  const kindsText = d => (kindsOf(d).length === m.KINDS.length ? 'every kind' : kindsOf(d).join(', '));
  const rolesText = d => {
    const per = kindsOf(d).map(k => [k, m.rolesFor(d, k)]);
    const same = per.every(([, r]) => r.join() === per[0][1].join());
    return same ? roleList(per[0][1]) : per.map(([k, r]) => `${k}: ${roleList(r)}`).join('; ');
  };
  const goes = d => (d.to === 'SAME' ? 'stays' : `→ ${stageLabel(m, d.to)}`);
  const fromText = d => d.from.map(s => stageLabel(m, s)).join(', ');

  p('# Inspections, audits and quick checks',
    '',
    '> Generated from `src/lib/inspections/model.ts`. Do not edit by hand.',
    '> Regenerate with `npm run gen:docs`; `npm run check:docs` fails if this file is out of date.',
    '',
    '> **This describes the decision layer only** (`model.ts` and `engine.ts`): tested, but not used by the app yet. See "Not built yet".',
    '',
    '## What it is',
    '',
    'One record for every inspection, audit and quick check, from the plan to its closure. Each has a number',
    `(${m.KINDS.map(k => `\`${m.NUMBER_PREFIX[k]}-YYYY-NNNN\``).join(', ')}), moves through the stages below only by the steps below,`,
    'and carries a copy of the checklist it was made from, so a later change to a template never changes a finished record.',
    'It replaces three things that exist today and do not talk to each other: the Inspections screen (collection `inspections`),',
    'the Audit & Inspection screen (collection `audits`, whose checklists are written inside the screen) and the Checklists and',
    'Housekeeping screens (`checklist_templates`, `checklist_runs`).',
    '',
    '## Kinds',
    '',
    '| Kind | What it is | Conducted by | Closed by | Number | Created in |', '|---|---|---|---|---|---|',
    ...m.KINDS.map(k => `| ${m.KIND_LABEL[k]} (\`${k}\`) | ${cell(m.KIND_HELP[k])} | ${roleList(m.CONDUCTORS[k])} | ${m.REVIEWED_KINDS.includes(k) ? roleList(m.CLOSERS[k]) + ', not the conductor' : 'the conductor, by completing it'} | \`${m.NUMBER_PREFIX[k]}-YYYY-NNNN\` | ${m.CREATE_STAGES[k].map(s => stageLabel(m, s)).join(' or ')} |`),
    '',
    '## Stages',
    '',
    '| Stage | Meaning |', '|---|---|',
    ...m.STAGES.map(s => `| ${stageLabel(m, s)} (\`${s}\`) | ${cell(m.STAGE_HELP[s])} |`),
    '',
    `Answers and findings can change only while a record is ${m.ANSWERABLE_STAGES.map(s => stageLabel(m, s).toLowerCase()).join(' or ')}, and only by the conductor.`,
    `A cancelled record stays in the register and in exports but is not counted (${names(m.NOT_COUNTED_STAGES)}).`,
    '',
    '## Steps: who may do what',
    '',
    '| Step | From | To | Kinds | Roles | Who | Written note | Records |', '|---|---|---|---|---|---|---|---|',
    ...steps.map(d => `| ${d.label} | ${fromText(d)} | ${goes(d)} | ${kindsText(d)} | ${rolesText(d)} | ${WHO[d.actor]} | ${d.reason ? `required, at least ${d.minNote ?? m.MIN_REASON_CHARS} characters` : 'no'} | ${[d.record ? `a signed \`${d.record}\` record` : '', d.createsActions ? 'turns the findings into actions' : ''].filter(Boolean).join('; ') || '—'} |`),
    '',
    `Administrators (${roleList(m.OVERRIDERS)}) can do a conductor or reviewer step they are not entitled to, but only with a written justification of at least ${m.MIN_JUSTIFICATION_CHARS} characters, which is recorded and flagged in the history.`,
    '',
    '## Before a step: the gates',
    '',
    'Every gate is a hard requirement. Nobody can pass one by writing a justification.',
    '',
    '| Step | Must be true |', '|---|---|',
    ...Object.entries(m.STEP_GATES).map(([id, gates]) => `| ${m.STEPS[id].label} | ${gates.map(g => m.GATES[g]).join('; ')} |`),
    '',
    '## Answers, findings and the score',
    '',
    `Each checklist item is answered ${m.ANSWERS.map(a => `\`${a}\``).join(', ')}. An item with no valid answer is unanswered, which is not the same as not applicable.`,
    `An item answered ${m.FINDING_ANSWERS.map(a => `\`${a}\``).join(' or ')} needs a finding: a description of at least ${m.MIN_FINDING_CHARS} characters, a risk (${m.RISKS.join(', ')}), a person responsible and a due date.`,
    'Evidence is optional. When given it must be an https link; the screens still to be built will offer only files that were really uploaded, never made-up links.',
    '',
    `The score is the answers' worth added up and divided by the items that count: pass ${m.SCORE_WEIGHT.pass}, partial ${m.SCORE_WEIGHT.partial}, fail ${m.SCORE_WEIGHT.fail}; not applicable is left out.`,
    `It is shown as a percentage to ${m.SCORE_DECIMALS} decimal place. It is **not available** (empty, never 0 or 100) while any item is unanswered, or when every item is not applicable.`,
    'No pass or fail verdict is attached to a percentage: no threshold is built in.',
    '',
    '## Numbers and overdue',
    '',
    `Numbers are ${m.KINDS.map(k => `\`${m.NUMBER_PREFIX[k]}-YYYY-NNNN\``).join(', ')}: one yearly counter per kind and organisation (counter documents \`${m.KINDS.map(k => m.counterDocId(k, '<org>', 2026)).join('`, `')}\`).`,
    `A record is overdue when it is still ${m.TO_DO_STAGES.map(s => stageLabel(m, s).toLowerCase()).join(' or ')} and its due date is before today. Overdue is worked out when it is shown; it is never stored as a status.`,
    '',
    '## Defaults to confirm with the client\'s procedure',
    '',
    'These are defaults. Each is one line in `model.ts`, and the tests show where it matters.',
    '',
    `1. Quick checks are not reviewed: completing one closes it. Its findings still become actions. Whoever may be on site (${roleList(m.CONDUCTORS.quick)}) can run one.`,
    `2. Inspections and audits are conducted by ${roleList(m.CONDUCTORS.inspection)}, not by workers. An inspection is reviewed by ${roleList(m.CLOSERS.inspection)}; an audit is closed only by ${roleList(m.CLOSERS.audit)}. In both the reviewer is never the conductor.`,
    '3. Closing does not wait for the corrective actions to be finished: the actions have their own steps and their own verification.',
    '4. A failed or a partial answer both need a finding. Not applicable needs no reason.',
    '5. Nothing can be submitted with an unanswered item.',
    '6. A closed record can be reopened only by an approver, with a written reason, and never a quick check.',
    '7. Reviewers can cancel a record at any open stage, with a written reason.',
    '8. Any member of staff can add a note to a record that is not cancelled.',
    `9. Quick checks have their own number (\`${m.NUMBER_PREFIX.quick}\`) so that daily rounds do not use up the inspection numbers.`,
    '10. The score is not turned into pass or fail: the client decides the thresholds, if any.',
    '',
    '## Not built yet',
    '',
    'This delivery is the decision layer. It does not yet include:',
    '',
    '- the write plans (the document a step writes, with its history, its times and its number) and the notifications;',
    '- the Firestore rules generated from `model.ts`. Until then `inspections`, `audits`, `checklist_templates` and `checklist_runs` keep the interim role lock in `firestore.rules`;',
    '- the service, the screens, the upload of evidence, the template library with versions and the creation of actions from findings;',
    '- the move of old inspections, audits and checklist runs into the new records.',
    '',
    '## What the old screens get wrong, which this replaces',
    '',
    'Found by reading their code (the blank-run score was read, not run):',
    '',
    '- the inspection creation form saves random stock-photo links as evidence instead of the files that were chosen;',
    '- a checklist run in which nothing was answered scores 100%, because every item starts as not applicable and not applicable is left out;',
    '- findings with a required corrective action never become actions;',
    '- audit numbers are random (`AUD-YYYY-` and four random digits) and inspections have no number;',
    '- "Overdue" is a status that nothing ever sets, so that tab is always empty;',
    '- "completed" means three different things on three screens;',
    '- converting a finding into an incident report makes any finding that is not an unsafe act or condition an "Incident", with no link back;',
    '- checklist templates have no versions, and 50 templates written in `src/data.ts` stand in whenever the database has none;',
    '- audits carry no project, so a restricted user sees every audit of the organisation.',
  );
  return out.join('\n');
}
