// The checks a step's grades pass before they count: `record` applies them to
// the grades it saves, and `regrade` to the grades it reports, so that a
// regrade is a grade record would have taken.

import { Refused } from './refused.mjs';

export const VERDICTS = ['Pass', 'Fail', 'Not proven'];
export const SKIPPED = 'Not run'; // the verdict skip records

// Refuses grades that name no verdict or line, leave a `judge` criterion
// ungraded or without evidence, or give a Pass that a failed assertion, an
// unchecked turn or a criterion not passed rules out.
export function validateGrades(grades, uatCase, assertionResults, checks) {
  if (!VERDICTS.includes(grades.verdict)) throw new Refused(`verdict must be one of ${VERDICTS.join(', ')}`);
  if (!grades.line) throw new Refused('grades need a line: what was checked, in one sentence');
  const judged = new Map((grades.judge ?? []).map((g) => [g.criterion, g]));
  for (const { judge } of (uatCase.assertions ?? []).filter((a) => a.judge)) {
    const grade = judged.get(judge);
    if (!grade) throw new Refused(`judge criterion not graded: ${judge}`);
    if (!grade.evidence) throw new Refused(`no evidence for criterion: ${judge}`);
  }
  if (grades.verdict !== 'Pass') return;
  const [unchecked] = uncheckedTurns(uatCase, checks);
  if (unchecked !== undefined) throw new Refused(`cannot be Pass: turn ${unchecked} was never checked`);
  const failed = failedAssertions(assertionResults);
  if (failed.length > 0) throw new Refused(`cannot be Pass: failed assertions: ${failed.join(', ')}`);
  const unproven = (grades.judge ?? []).filter((g) => g.result !== 'pass').map((g) => g.criterion);
  if (unproven.length > 0) throw new Refused(`cannot be Pass: criteria not passed: ${unproven.join('; ')}`);
}

// The names of the assertions that failed among `assertionResults`.
export const failedAssertions = (assertionResults) => assertionResults.filter((r) => !r.ok).map((r) => r.name);

// Every assertion result of a step's checks.json: each turn's, then the final.
export const assertionResultsOf = (checks) => [...Object.values(checks.turns).flat(), ...checks.final];

// The numbers of the case's turns with assertions of their own that the
// step's checks.json never checked, since the turn was never sent.
export const uncheckedTurns = (uatCase, checks) => (uatCase.turns ?? []).flatMap((turn, index) => (turn.assertions && !checks.turns[index + 1] ? [index + 1] : []));
