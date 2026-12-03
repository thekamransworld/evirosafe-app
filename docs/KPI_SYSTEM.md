# HSE statistics and injury rates

> Generated from `src/lib/kpiCalculations.ts`. Do not edit by hand.
> Regenerate with `npm run gen:docs`; `npm run check:docs` fails if this file is out of date.

## Where the numbers come from

- **Counts** come from the incident reports. A draft or a cancelled report is never counted.
- **Hours** come from the Man-Hours log (the company's own hours plus the contractors' hours) and from nowhere else. They are never estimated from a head count.
- **With no hours logged for the period, a rate is "not available"**: it is shown as a dash or as "not available", never as 0 and never worked out from invented hours. The counts are still shown.
- **One calculation** serves the dashboard, the KPI dashboard, HSE Statistics and the exports, so they agree.
- Periods on the dashboards are the calendar year to date unless the screen has a period selector.

## Rates

All rates are per 1,000,000 exposure hours (ISO), except the days-away rate, which follows OSHA and is per 200,000 hours. The KPI dashboard can show the OSHA equivalent of the others (divide by 5).

| Rate | Formula |
|---|---|
| LTIFR, lost-time injury frequency rate | (lost-time injuries, fatalities included) x base / hours |
| TRIFR, total recordable injury frequency rate | (lost-time injuries + restricted work cases + medical treatment cases) x base / hours |
| NMFR, near-miss frequency rate | near misses x base / hours |
| FAFR, fatal accident frequency rate | fatalities x base / hours |
| MTCR, medical treatment case rate | medical treatment cases x base / hours |
| AIFR, all-injury frequency rate | (TRI + first aid cases) x base / hours |
| DAR, days-away rate (OSHA) | (lost-time injuries + restricted work cases) x 200,000 / hours |
| SR, severity rate | lost days x base / hours, known only when every lost-time injury has its lost days recorded |

## What counts as what

A report is counted by its type. A fatality is a report whose triage classification is "Fatal", whatever its type; it counts once as a fatality, as a lost-time injury and as a recordable case.

| Counts as | Report types |
|---|---|
| Lost-time injury (LTI) | `Lost Time Injury (LTI)`, `LTI`, `Lost Time Injury` |
| Restricted work case (RWC) | `Restricted Work Case (RWC)`, `RWC`, `Restricted Work`, `Restricted Work Case` |
| Medical treatment case (MTC) | `Medical Treatment Case (MTC)`, `MTC`, `Medical Treatment`, `Medical Treatment Case` |
| First aid case (FAC) | `First Aid Case (FAC)`, `FAC`, `First Aid`, `First Aid Case` |
| Near miss | `Near Miss`, `Near-Miss`, `Near Miss Incident` |
| Unsafe act | `Unsafe Act`, `Unsafe Behavior`, `Behavioural` |
| Unsafe condition | `Unsafe Condition`, `Hazard`, `Condition` |
| Property damage (a count, not in any rate) | `Property / Asset Damage`, `Property Damage`, `Equipment Damage`, `Material Damage` |
| Environmental incident (a count, not in any rate) | `Environmental Incident`, `Environmental`, `Spill`, `Pollution` |

The names after the first in each row are older spellings, kept so older data still counts. A report type that is in no row (for example a fire event, a leadership event or a positive observation) is not counted in these statistics.

## Defaults to confirm

These are the usual conventions, not facts about the client. Change them in `kpiCalculations.ts` and every screen follows.

1. Rates are per 1,000,000 hours (ISO), as decided; DART alone is per 200,000 (OSHA).
2. A fatality counts as a lost-time injury and as a recordable case, once.
3. Recordable means lost time, restricted work or medical treatment. First aid is not recordable.
4. An "Accident" or an "Incident" report has no outcome of its own: it counts only when its triage classification is "Fatal".
5. A fire event is not counted in any rate. Property damage and environmental incidents are counted but are not in any rate.
6. The incident date is the date it occurred; if that is missing, the date it was reported.

## Known limits

- **The severity rate is not available**: no screen records lost days yet, so it is shown as "not available" whenever a lost-time injury has none. It needs a lost-days field when an injury is closed.
- **Training compliance is not available**: it is not wired to the training records on these screens, and the placeholder figure that used to be shown has been removed.
- The industry benchmark figures on the KPI dashboard and in HSE Statistics are labelled "illustrative (unverified)": no source for them has been provided.
- The "safety score" in HSE Statistics is a composite index with weights of its own, not from any standard.
- Months with no hours logged have no point on the monthly charts.

