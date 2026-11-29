// The order of the morning review, the cases of the unreviewed runs as the
// UAT board shows them. It is a pure function of the runs' results, so a
// review is sorted the same way every time, and it reads no file: run.mjs
// gathers each case from its run folder and gives it here.
//
// A case needs a look when a grade may be wrong, for each of these reasons,
// in this order:
//
//   not-passed        its verdict is not Pass, a skip's Not run included
//   drift             its run added a question the case did not hold
//   reset             its step was reset and run again
//   uncited-evidence  a `judge` criterion's evidence cites nothing a reader
//                     can check (see cites)
//
// Every other case is a clean pass: every assertion passed and no drift, and
// the review folds it away. The cases that need a look come first, by their
// first reason in the order above, then the clean passes; within each, by when
// their run started, then by the case's place in its run.

export const LOOK_REASONS = ['not-passed', 'drift', 'reset', 'uncited-evidence'];

// Whether `evidence` cites what a reader can check, as GRADING.md asks for:
// a quote of three words or more, in double quotes or typographic quotes, a
// command's output in backticks, or a file and line (`SKILL.md:12`,
// `docs/plan.md:3`). A word in quotes, such as looked "fine", quotes nothing a
// reader can find, and a file named without its line is not enough.
const CITATION = [/"[^"\s]+(?:\s+[^"\s]+){2,}"/, /“[^”\s]+(?:\s+[^”\s]+){2,}”/, /`[^`]+`/, /[\w-]+\.[A-Za-z]\w*:\d+/];
export const cites = (evidence) => typeof evidence === 'string' && CITATION.some((pattern) => pattern.test(evidence));

// Why the case `entry` needs a look, as LOOK_REASONS names them in their
// order: none for a clean pass.
function lookOf(entry) {
  const reasons = {
    'not-passed': entry.verdict !== 'Pass',
    drift: entry.drift > 0,
    reset: entry.resets > 0,
    'uncited-evidence': entry.criteria.some((criterion) => !criterion.cited),
  };
  return LOOK_REASONS.filter((reason) => reasons[reason]);
}

// `runs`, each { run, createdAt }, in the order they started, and two that
// started at the same moment in the order of their `run` names.
export const runOrder = (runs) => [...runs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.run < b.run ? -1 : a.run > b.run ? 1 : 0));

// The review of `runs`, each { run, createdAt, cases } with its cases in run
// order, each case as run.mjs gathers it, with its criteria marked cited or
// not: every case of every run, with why it needs a look (`look`, empty for a
// clean pass), sorted as above.
export function morningReview(runs) {
  const cases = runOrder(runs).flatMap((run, runIndex) => run.cases.map((entry, position) => ({ entry: { ...entry, look: lookOf(entry) }, runIndex, position })));
  const rank = ({ entry }) => (entry.look.length === 0 ? LOOK_REASONS.length : LOOK_REASONS.indexOf(entry.look[0]));
  return cases.sort((a, b) => rank(a) - rank(b) || a.runIndex - b.runIndex || a.position - b.position).map(({ entry }) => entry);
}
