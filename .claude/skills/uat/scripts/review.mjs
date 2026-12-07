// The order of the morning review, the unreviewed runs and their cases as the
// UAT board shows them. It is a pure function of the runs' results, so a
// review is sorted the same way every time, and it reads no file: run.mjs
// gathers each case from its run folder and gives it here.
//
// A case needs a look when a grade may be wrong, or when its case session
// left behind what the grade does not cover, for each of these reasons, in
// this order:
//
//   not-passed        its verdict is not Pass, a skip's Not run included
//   drift             its run added a question the case did not hold
//   reset             its step was reset and run again
//   uncited-evidence  a `judge` criterion's evidence cites nothing a reader
//                     can check (see cites)
//   left-running      its step left a process running, which the UAT driver
//                     stopped once the step was graded (processes.mjs): run.mjs
//                     gives each case the processes stopped as `leftRunning`
//
// Every other case is a clean pass: it passed and none of these reasons holds,
// and the review folds it away.
//
// The review is grouped by run, so no case sits beside another run's: the
// newest run first, a run whose start cannot be read after the rest, and two
// that started at the same moment in the order of their names. Within a run,
// the cases that need a look come first, by their first reason in the order
// above, then the clean passes; within each, by the case's place in its run.

export const LOOK_REASONS = ['not-passed', 'drift', 'reset', 'uncited-evidence', 'left-running'];

// Whether `evidence` cites what a reader can check, as GRADING.md asks for:
// a quote of three words or more, in double quotes or typographic quotes, a
// command's output in backticks, more than one word, or a file and line
// (`SKILL.md:12`, `docs/plan.md:3`, `Makefile:12`). A word in quotes, such as
// looked "fine", quotes nothing a reader can find, and a file named without
// its line is not enough, in backticks or not. A file and line is a name with
// an extension, or a path with a folder, or a name that starts with a capital
// letter, as Makefile does, then a colon and the line.
const CITATION = [
  /"[^"\s]+(?:\s+[^"\s]+){2,}"/,
  /“[^”\s]+(?:\s+[^”\s]+){2,}”/,
  /`[^`]*\S\s+\S[^`]*`/,
  /(?:[\w-]+\.[A-Za-z]\w*|[\w.-]*\/[\w./-]*[\w-]|\b[A-Z][\w-]*):\d+/,
];
export const cites = (evidence) => typeof evidence === 'string' && CITATION.some((pattern) => pattern.test(evidence));

// Why the case `entry` needs a look, as LOOK_REASONS names them in their
// order: none for a clean pass.
function lookOf(entry) {
  const reasons = {
    'not-passed': entry.verdict !== 'Pass',
    drift: entry.drift > 0,
    reset: entry.resets > 0,
    'uncited-evidence': entry.criteria.some((criterion) => !criterion.cited),
    'left-running': entry.leftRunning.length > 0,
  };
  return LOOK_REASONS.filter((reason) => reasons[reason]);
}

// `runs`, each { run, createdAt }, in the order they started, then each whose
// start cannot be read, and two that started at the same moment in the order
// of their `run` names.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const startOf = (run) => {
  const at = Date.parse(run.createdAt);
  return Number.isNaN(at) ? Infinity : at;
};
export const runOrder = (runs) => [...runs].sort((a, b) => compare(startOf(a), startOf(b)) || compare(a.run, b.run));

// `runs` newest first, then each whose start cannot be read, and two that
// started at the same moment in the order of their `run` names.
const newest = (run) => -startOf(run);
const unread = (run) => startOf(run) === Infinity;
export const latestFirst = (runs) => [...runs].sort((a, b) => compare(unread(a), unread(b)) || compare(newest(a), newest(b)) || compare(a.run, b.run));

// The cases of one run, each as run.mjs gathers it, with why it needs a look
// (`look`, empty for a clean pass), sorted as above.
function runCases(cases) {
  const rank = ({ entry }) => (entry.look.length === 0 ? LOOK_REASONS.length : LOOK_REASONS.indexOf(entry.look[0]));
  return cases
    .map((entry, position) => ({ entry: { ...entry, look: lookOf(entry) }, position }))
    .sort((a, b) => rank(a) - rank(b) || a.position - b.position)
    .map(({ entry }) => entry);
}

// The review of `runs`, each { run, createdAt, cases } with its cases in run
// order, each case as run.mjs gathers it, with its criteria marked cited or
// not: each run, newest first, with its `entries`, every case with why it
// needs a look (`look`, empty for a clean pass), sorted as above, and its
// `cases`, their ids in run order.
export function morningReview(runs) {
  return latestFirst(runs).map(({ cases, ...run }) => ({ ...run, cases: cases.map((entry) => entry.case), entries: runCases(cases) }));
}
