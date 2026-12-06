// The checks a step's grades pass before they count: `record` applies them to
// the grades it saves, and `regrade` to the grades it reports, so that a
// regrade is a grade record would have taken.

import { Refused } from './refused.mjs';

export const VERDICTS = ['Pass', 'Fail', 'Not proven'];
export const SKIPPED = 'Not run'; // the verdict skip records

// The `judge` criteria among `assertions`, each with its number: its 1-based
// place among them, in the order given. A grade names each criterion by it.
export const judgeCriteria = (assertions = []) => assertions.filter((a) => a.judge).map(({ judge }, index) => ({ id: index + 1, criterion: judge }));

// Refuses grades that name no verdict or line, leave a `judge` criterion
// ungraded or without evidence, grade one twice or one the case does not
// have, or give a Pass that a failed assertion, an unchecked turn or a
// criterion not passed rules out. Each `judge` entry names its criterion by
// its number, `id`. Returns the grades it accepted, with each `judge` entry
// as `{ criterion, result, evidence }`, in the case's order, `criterion` the
// case's own text whatever text the entry held.
export function validateGrades(grades, uatCase, assertionResults, checks) {
  if (!VERDICTS.includes(grades.verdict)) throw new Refused(`verdict must be one of ${VERDICTS.join(', ')}`);
  if (!grades.line) throw new Refused('grades need a line: what was checked, in one sentence');
  const entries = grades.judge ?? [];
  if (!Array.isArray(entries)) throw new Refused('judge must be a list: one entry per criterion, each with its number as id');
  const judge = matchJudgeEntries(entries, judgeCriteria(uatCase.assertions));
  const accepted = { ...grades, judge };
  if (grades.verdict !== 'Pass') return accepted;
  const [unchecked] = uncheckedTurns(uatCase, checks);
  if (unchecked !== undefined) throw new Refused(`cannot be Pass: turn ${unchecked} was never checked`);
  const failed = failedAssertions(assertionResults);
  if (failed.length > 0) throw new Refused(`cannot be Pass: failed assertions: ${failed.join(', ')}`);
  const unproven = judge.filter((g) => g.result !== 'pass').map((g) => g.criterion);
  if (unproven.length > 0) throw new Refused(`cannot be Pass: criteria not passed: ${unproven.join('; ')}`);
  return accepted;
}

// The `entries` of a grade's `judge` matched to the case's `criteria` by
// number, as `{ criterion, result, evidence }` in the case's order. Refuses,
// in one message, every criterion left out or given twice, each by its number
// and the case's text, and every number not in the case, then every criterion
// graded without evidence. The driver quotes a refusal in the evidence of a
// grade refused twice, which the morning review reads, so the text is there
// beside each number (GRADING.md, Clarity).
function matchJudgeEntries(entries, criteria) {
  const known = new Set(criteria.map(({ id }) => id));
  const given = entries.map((entry) => entry?.id);
  const named = ({ id, criterion }) => `${id} "${criterion}"`;
  const missing = criteria.filter(({ id }) => !given.includes(id)).map(named);
  const twice = criteria.filter(({ id }) => given.filter((g) => g === id).length > 1).map(named);
  const unknown = [...new Set(given.filter((id) => !known.has(id)).map((id) => (id === undefined ? 'an entry with no id' : JSON.stringify(id))))];
  const problems = [
    ...(missing.length > 0 ? [`not graded: ${missing.join(', ')}`] : []),
    ...(twice.length > 0 ? [`graded twice: ${twice.join(', ')}`] : []),
    ...(unknown.length > 0 ? [`not in the case: ${unknown.join(', ')}`] : []),
  ];
  if (problems.length > 0) throw new Refused(`judge criteria ${problems.join('; ')}`);
  const entryOf = (id) => entries.find((entry) => entry?.id === id);
  const unevidenced = criteria.filter(({ id }) => !entryOf(id).evidence).map(({ id, criterion }) => `no evidence for criterion ${id}: ${criterion}`);
  if (unevidenced.length > 0) throw new Refused(unevidenced.join('; '));
  return criteria.map(({ id, criterion }) => {
    const { result, evidence } = entryOf(id);
    return { criterion, result, evidence };
  });
}

// The names of the assertions that failed among `assertionResults`.
export const failedAssertions = (assertionResults) => assertionResults.filter((r) => !r.ok).map((r) => r.name);

// Every assertion result of a step's checks.json: each turn's, then the final.
export const assertionResultsOf = (checks) => [...Object.values(checks.turns).flat(), ...checks.final];

// The numbers of the case's turns with assertions of their own that the
// step's checks.json never checked, since the turn was never sent.
export const uncheckedTurns = (uatCase, checks) => (uatCase.turns ?? []).flatMap((turn, index) => (turn.assertions && !checks.turns[index + 1] ? [index + 1] : []));
