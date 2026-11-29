// Closing the morning review on the UAT board: the steps from the night's
// unreviewed runs to the pull request that reviews them, in this order.
//
//   issue   opens each batch's "UAT batch N" issue with gh, or links the open
//           one: the one gh last listed whose body names the batch's --cases
//           list, or the one the person names
//   report  runs `report --issue <n>` for each run, in the order the runs
//           started, so the ledger entries name the issue that reports them
//   commit  commits the ledger and the drift in the queue's worktree, as one
//           commit for the night on the queue's branch, on top of origin/main
//   push    pushes that branch to origin
//   pr      opens the one pull request from that branch to main, whose body
//           closes each batch issue whose runs passed every case, and links
//           each other one
//   clean   runs `clean` for one run whose pull request is open, merged or
//           not, naming first any case that did not pass, whose working copy
//           and session log it deletes
//
// A step writes outside the run folders, so each works in two calls. The
// first, with no `confirm`, returns the exact commands the step would run, a
// line each, with the input each reads, and `confirm`, the digest of those
// commands and of the commit they start from: it runs nothing. The second
// runs them only when it carries that same digest, computed again from what
// the step would run then, so a confirmation of other commands, or of a step
// whose state has changed since, is refused. Nothing leaves the machine
// without that second call. A step whose work is done says so, `done`, and has
// nothing to confirm, and a step whose step before it is not done is refused,
// naming it.
//
// run.mjs gives the context: `night()`, the night it gathers (closingNight
// there), with the runs, the queue's worktree and how to read its git and its
// ledger, and `closedRun(name)`, the run of that name whose pull request is
// open, for clean, which needs no night: a run stays cleanable once its review
// merged. A run that ran its cases outside the worktree is not closed here:
// each answer of a step but clean names the night's runs as `runs`, and each
// such run as `elsewhere`.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { refused } from './board.mjs';
import { readJsonOrNull, writeJson } from './json-file.mjs';
import { Refused } from './refused.mjs';

// What closing records in each run folder: the issue that reports its batch,
// the night's commit, and the pull request that reviews it.
export const CLOSING_FILE = 'closing.json';

// Each step, the step it comes after, and what it does, in their order.
const ORDER = [
  ['issue', null, 'open or link each batch\'s issue'],
  ['report', 'issue', 'run report --issue for each run'],
  ['commit', 'report', 'commit the ledger and the drift'],
  ['push', 'commit', 'push the queue\'s branch'],
  ['pr', 'push', 'open the pull request'],
  ['clean', null, 'clean a reviewed run'],
];
export const STEPS = ORDER.map(([step]) => step);
const BEFORE = Object.fromEntries(ORDER.map(([step, before]) => [step, before]));
const WHAT = Object.fromEntries(ORDER.map(([step, , what]) => [step, what]));

// The longest one command may take before it is stopped.
const COMMAND_MS = 120_000;

const plural = (count, noun, many = `${noun}s`) => `${count} ${count === 1 ? noun : many}`;
// The verdict of a passed case, as record saves it.
const PASS = 'Pass';

// An argument as a command line shows it: in double quotes unless it holds
// only characters no shell reads.
const asShown = (arg) => (/^[\w.\\/:@=+,-]+$/.test(arg) ? arg : `"${arg}"`);
export const commandLine = (argv) => argv.map(asShown).join(' ');

// A command of a step: `argv` run in `cwd`, reading `input` on stdin when
// given. gh runs through the shell, so that a gh.cmd on PATH runs too, and so
// each of its arguments must hold only what no shell reads inside double
// quotes. `after` records what the command did, from its output.
function command(cwd, argv, { input, shell = false, after } = {}) {
  if (shell && argv.some((arg) => !/^[\w .,:#/()=+-]*$/.test(arg))) {
    throw new Refused(`the board runs gh through the shell, and ${JSON.stringify(argv)} holds an argument a shell would read: run it by hand`);
  }
  return { cwd, argv, line: commandLine(argv), ...(input === undefined ? {} : { input }), shell, after };
}

// The digest a confirmation carries: of the step, the run it is for, the
// commit its commands start from, each command's folder, arguments and input,
// and the issues it links.
function digestOf(step, body, plan) {
  const what = {
    step,
    run: body.run ?? null,
    basis: plan.basis ?? null,
    commands: plan.commands.map(({ cwd, argv, input }) => ({ cwd, argv, input: input ?? null })),
    links: plan.links ?? [],
  };
  return createHash('sha256').update(JSON.stringify(what)).digest('hex');
}

// Adds `fields` to the closing record of the run `run`.
const recordClosing = (run, fields) => writeJson(join(run.folder, CLOSING_FILE), { ...(readJsonOrNull(join(run.folder, CLOSING_FILE)) ?? {}), ...fields });

// The first value of the closing record's `field` that one of `runs` holds.
const recordedIn = (runs, field) => runs.map((run) => run.closing?.[field]).find((value) => value !== undefined);

// The URL of the issue or pull request that gh printed, as `kind` (issues or
// pull) names it.
function urlIn(stdout, kind) {
  const url = stdout.trim().split(/\r?\n/).reverse().find((line) => new RegExp(`/${kind}/\\d+$`).test(line.trim()));
  if (url === undefined) throw new Refused(`gh printed no URL of the ${kind === 'pull' ? 'pull request' : 'issue'} it opened: ${stdout.trim()}`);
  return url.trim();
}

// The night's runs by batch, their --cases list, in the order their runs started.
function batchesOf(night) {
  const batches = new Map();
  for (const run of night.runs) {
    const key = run.cases.join(',');
    if (!batches.has(key)) batches.set(key, { key, cases: run.cases, runs: [] });
    batches.get(key).runs.push(run);
  }
  return [...batches.values()];
}

// Whether every case of the run passed.
const passedAll = (run) => run.cases.every((id) => run.verdicts[id] === PASS);
// Each case of the run that did not pass, with its verdict, a skip's included.
const notPassed = (run) => run.cases.filter((id) => run.verdicts[id] !== PASS).map((id) => ({ case: id, verdict: run.verdicts[id] }));
// The run's ref, as an issue or pull request names it, when it is not main.
const offMain = (run) => (run.ref && run.ref !== 'main' ? `, at \`${run.ref}\`` : '');

// The title of a batch's new issue, which status finds as a "UAT batch" issue.
const issueTitle = (batch) => `UAT batch from ${batch.cases[0]}, ${plural(batch.cases.length, 'case')}`;

// The body of a batch's issue: its runs, its --cases list on a line of its
// own, as status finds a batch's issue by, and each run's summary, whose
// paths run.mjs has taken out. It leaves the machine.
function issueBody(batch) {
  return [
    `The UAT batch below ran in ${plural(batch.runs.length, 'run')}, ${batch.runs.map((run) => `\`${run.run}\`${offMain(run)}`).join(', ')}. This issue reports ${batch.runs.length === 1 ? 'it' : 'them'}, and the pull request of the review links or closes it.`,
    '',
    '```text',
    `--cases ${batch.key}`,
    '```',
    '',
    ...batch.runs.flatMap((run) => [`## \`${run.run}\``, '', run.summary.trim(), '']),
  ].join('\n');
}

// The issue step: for each batch, the issue recorded for it, or one to link,
// the one `links` names for its --cases list, or else the open one gh last
// listed for it, or else the gh command that opens it. When gh has listed no
// issue since the board started, it warns that an open one may exist.
function planIssue(night, body) {
  const links = body.links ?? {};
  if (typeof links !== 'object' || links === null || Array.isArray(links) || !Object.values(links).every((n) => Number.isInteger(n) && n > 0)) {
    throw refused(400, '"links" maps a batch\'s --cases list to the number of the open issue to link it to');
  }
  const commands = [];
  const linked = [];
  const done = [];
  for (const batch of batchesOf(night)) {
    const entry = { cases: batch.cases, runs: batch.runs.map((run) => run.run) };
    const recorded = recordedIn(batch.runs, 'issue');
    if (batch.runs.every((run) => run.closing?.issue !== undefined)) {
      done.push({ ...entry, issue: recorded });
      continue;
    }
    const record = (issue) => batch.runs.forEach((run) => recordClosing(run, { issue }));
    const issue = links[batch.key] ?? recorded ?? night.tracking(batch.cases)?.[0];
    if (issue !== undefined) {
      linked.push({ ...entry, issue, record: () => record(issue) });
      continue;
    }
    commands.push(command(night.worktree, ['gh', 'issue', 'create', '--title', issueTitle(batch), '--body-file', '-'], {
      input: issueBody(batch),
      shell: true,
      after: (stdout) => record(Number(urlIn(stdout, 'issues').match(/(\d+)$/)[1])),
    }));
  }
  const unlisted = commands.length > 0 && night.tracking([]) === null;
  return {
    status: commands.length === 0 && linked.length === 0 ? 'done' : 'confirm',
    commands,
    links: linked.map(({ record, ...each }) => each),
    issues: done,
    warning: unlisted ? 'gh has listed no open issue since the board started, so an open "UAT batch" issue may already track a batch: look for one first, and link it instead' : null,
    apply: () => linked.forEach((each) => each.record()),
  };
}

// Whether the ledger in the worktree holds the run's report with its issue:
// each case it recorded has the entry the run left, with that issue, or one a
// later run left.
function reportedWithIssue(ledger, run) {
  return run.recorded.every((id) => {
    const entry = ledger[id];
    if (!entry) return false;
    const [at, ran] = [Date.parse(entry.date), Date.parse(run.createdAt)];
    return at > ran || (at === ran && entry.issue === run.closing?.issue);
  });
}

// The report step: `report --issue` for each run, all of them in the order
// they started once one lacks it, so that a later run's entry for a case they
// share is the one the ledger keeps.
function planReport(night) {
  const ledger = night.ledger();
  if (night.runs.every((run) => reportedWithIssue(ledger, run))) return { status: 'done', commands: [] };
  return {
    status: 'confirm',
    commands: night.runs.map((run) => command(night.worktree, [process.execPath, night.script, 'report', '--run', run.folder, '--issue', String(run.closing.issue)])),
  };
}

// The files under the ledger and the cases folder that the worktree changes.
function changedFiles(night) {
  const entries = night.gitRaw(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', night.ledgerPath, night.casesPath]).split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < entries.length; i += 1) {
    files.push(entries[i].slice(3));
    if (/^[RC]/.test(entries[i])) i += 1;
  }
  return files;
}

// The commit step: the changed ledger and case files, committed as one commit
// on the queue's branch, which is first brought to origin/main when it is
// elsewhere, as a board start at another ref leaves it, so that the pull
// request carries the night's commit alone. git carries the uncommitted
// changes over, and refuses to over one it would overwrite. Each run records
// the commit.
function planCommit(night) {
  const branch = night.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== night.branch) throw new Refused(`the queue's worktree ${night.worktree} is on ${branch}, not on ${night.branch}, where the night's review is committed: switch it back, then commit`);
  const files = changedFiles(night);
  const head = night.git(['rev-parse', 'HEAD']);
  if (files.length === 0) {
    const commit = recordedIn(night.runs, 'commit');
    if (night.runs.every((run) => run.closing?.commit !== undefined)) return { status: 'done', commands: [], commit };
    throw new Refused(`the ledger and the case files in the queue's worktree ${night.worktree} hold no change, so the night's ledger change is not there to commit`);
  }
  const message = `chore(uat): the ledger and drift of ${plural(night.runs.length, 'UAT run')}, ${night.runs.map((run) => run.run).join(', ')}`;
  const toMain = head === night.main ? [] : [command(night.worktree, ['git', 'checkout', '-q', '-B', night.branch, night.main])];
  return {
    status: 'confirm',
    basis: head,
    files,
    commands: [
      ...toMain,
      command(night.worktree, ['git', 'add', '--', ...files]),
      command(night.worktree, ['git', 'commit', '-q', '-m', message, '--', ...files], {
        after: () => {
          const commit = night.git(['rev-parse', 'HEAD']);
          night.runs.forEach((run) => recordClosing(run, { commit }));
        },
      }),
    ],
  };
}

// The push step: the queue's branch, unless origin holds it as it is.
function planPush(night) {
  if (changedFiles(night).length > 0) throw new Refused(`the ledger or a case file in the queue's worktree changed since the commit: ${WHAT.commit} first`);
  const head = night.git(['rev-parse', night.branch]);
  const pushed = night.git(['rev-parse', '-q', '--verify', `refs/remotes/origin/${night.branch}`], { allowFail: true });
  if (pushed === head) return { status: 'done', commands: [], commit: head };
  return { status: 'confirm', basis: head, commit: head, commands: [command(night.worktree, ['git', 'push', 'origin', night.branch])] };
}

// The body of the night's pull request: each run, and each batch issue it
// closes, when every case of the batch's runs passed, or links.
function prBody(night) {
  const runLine = (run) => {
    const failed = notPassed(run);
    const verdict = failed.length === 0 ? 'every case passed' : `${failed.map((each) => `\`${each.case}\` ${each.verdict}`).join(', ')}`;
    return `- \`${run.run}\`, \`--cases ${run.cases.join(',')}\`${offMain(run)}: ${verdict}. Reported in #${run.closing.issue}.`;
  };
  return [
    `The review of ${plural(night.runs.length, 'UAT run')}: the UAT ledger and the drift ${night.runs.length === 1 ? 'it' : 'they'} added to the case files, in one commit. Merging it is the review: check each grade against its evidence in the morning review on the UAT board first.`,
    '',
    ...night.runs.map(runLine),
    '',
    ...batchesOf(night).map((batch) => `${batch.runs.every(passedAll) ? 'Closes' : 'Refs'} #${recordedIn(batch.runs, 'issue')}`),
    '',
  ].join('\n');
}

// The pull request step: the one pull request from the queue's branch to
// main, recorded in each run once gh opened it.
function planPr(night) {
  if (night.runs.every((run) => run.closing?.pr !== undefined)) return { status: 'done', commands: [], pr: recordedIn(night.runs, 'pr') };
  const day = night.runs[0].createdAt.slice(0, 10);
  const title = `UAT review of ${plural(night.runs.length, 'run')}, from ${day}`;
  return {
    status: 'confirm',
    basis: night.git(['rev-parse', night.branch]),
    commands: [command(night.worktree, ['gh', 'pr', 'create', '--base', 'main', '--head', night.branch, '--title', title, '--body-file', '-'], {
      input: prBody(night),
      shell: true,
      after: (stdout) => {
        const url = urlIn(stdout, 'pull');
        night.runs.forEach((run) => recordClosing(run, { pr: url }));
      },
    })],
  };
}

// The clean step: `clean` for the run `body.run` once its pull request is
// open, with each of its cases that did not pass, named first.
function planClean(context, body) {
  if (typeof body.run !== 'string') throw refused(400, 'a clean names its run, as "run", the name of its run folder');
  const found = context.closedRun(body.run);
  if (found === null) throw refused(404, `no finished run ${body.run} in UAT_TARGET`);
  const { run, worktree, script } = found;
  if (run.closing?.pr === undefined) throw new Refused(`the run ${run.run} has no pull request open for its review yet: ${WHAT.pr} first, which cleaning waits for`);
  const failed = notPassed(run);
  const warning = failed.length === 0
    ? null
    : `${failed.map((each) => `${each.case} (${each.verdict})`).join(', ')} did not pass: clean deletes ${failed.length === 1 ? 'its' : 'their'} working copy and session log, which whoever investigates ${failed.length === 1 ? 'it' : 'them'} would read`;
  const about = { run: run.run, notPassed: failed, warning };
  if (run.cleaned) return { status: 'done', commands: [], ...about };
  return { status: 'confirm', ...about, commands: [command(worktree, [process.execPath, script, 'clean', '--run', run.folder])] };
}

const PLANS = { issue: planIssue, report: planReport, commit: planCommit, push: planPush, pr: planPr };

// The plan of `step`, a step but clean, for `night`, refused when the step
// before it is not done.
function planOf(night, step, body) {
  const before = BEFORE[step];
  if (before && planOf(night, before, {}).status !== 'done') {
    throw new Refused(`the ${step} step comes after the ${before} step, which has commands left to run: ${WHAT[before]} first`);
  }
  return PLANS[step](night, body);
}

// Runs `cmd` and resolves with its exit code and output, never prompting: no
// terminal prompt from git or gh, which nobody would answer.
function runCommand(cmd) {
  return new Promise((resolve) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
    const options = { cwd: cmd.cwd, env, windowsHide: true, timeout: COMMAND_MS };
    const child = cmd.shell ? spawn(cmd.line, { ...options, shell: true }) : spawn(cmd.argv[0], cmd.argv.slice(1), options);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code, stdout, stderr: signal ? `${stderr}stopped after ${COMMAND_MS / 1000} seconds` : stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(cmd.input ?? '');
  });
}

// What a step answers: its commands as they are shown, and what to confirm.
const answerOf = (step, body, { apply, commands, basis, ...plan }) => ({
  step,
  ...plan,
  commands: commands.map(({ cwd, argv, line, input }) => ({ cwd, argv, line, ...(input === undefined ? {} : { input }) })),
  ...(plan.status === 'confirm' ? { confirm: digestOf(step, body, { ...plan, basis, commands }) } : {}),
});

// The step whose commands are running, if any: one at a time.
let running = null;

// The board's POST /api/close: `body.step`, one of STEPS, for the `context`
// run.mjs gives. Without `body.confirm`, the step's plan, which runs nothing;
// with it, the step's commands, run one after another once it confirms them,
// stopping at the first that fails.
export async function closeStep(context, body) {
  const { step } = body;
  if (!STEPS.includes(step)) throw refused(400, `"step" is one of ${STEPS.join(', ')}, not ${JSON.stringify(step)}`);
  if (running) throw new Refused(`the ${running} step is running: wait for it to end`);
  let plan;
  let answer;
  if (step === 'clean') {
    plan = planClean(context, body);
    answer = answerOf(step, body, plan);
  } else {
    const night = context.night();
    plan = planOf(night, step, body);
    answer = { ...answerOf(step, body, plan), runs: night.runs.map((run) => run.run), elsewhere: night.elsewhere };
  }
  if (body.confirm === undefined) return answer;
  if (plan.status === 'done') throw new Refused(`the ${step} step has nothing left to run`);
  if (body.confirm !== answer.confirm) {
    throw new Refused(`that is not a confirmation of the commands the ${step} step runs now: read the step again, and confirm what it shows`);
  }
  running = step;
  try {
    const results = [];
    for (const cmd of plan.commands) {
      const { code, stdout, stderr } = await runCommand(cmd);
      if (code !== 0) {
        const before = results.length === 0 ? '' : `, after ${results.map((each) => each.line).join('; ')}`;
        throw new Refused(`${cmd.line} failed${code === null ? '' : ` (exit ${code})`}${before}: ${(stderr || stdout).trim()}`);
      }
      cmd.after?.(stdout);
      results.push({ line: cmd.line, output: stdout.trim() });
    }
    plan.apply?.();
    return { step, status: 'ran', results };
  } finally {
    running = null;
  }
}
