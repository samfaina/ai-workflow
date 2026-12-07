// Keeps the state of a UAT run: restores each UAT case's restore point into a
// working copy, grades what can be graded by a script, saves the results and
// writes the summary and the review. The conductor (SKILL.md), or in an
// unattended run the driver (driver.mjs), does the rest.
//
//   node run.mjs init   --run <dir> --source <repo> [--cases a,b] [--cases-dir <dir>]
//   node run.mjs next   --run <dir>
//   node run.mjs check  --run <dir> [--turn <n>]
//   node run.mjs record --run <dir> --grades <file> [--keep-point yes]
//   node run.mjs skip   --run <dir> --reason <text>
//   node run.mjs reset  --run <dir> --case <id>
//   node run.mjs drift  --run <dir> --when <question> --intent <answer> --reason <why>
//   node run.mjs report --run <dir> [--issue <n>]
//   node run.mjs clean  --run <dir>
//   node run.mjs retry  --run <dir>
//   node run.mjs regrade --run <dir> --case <id> [--cases-dir <dir>] [--judge-model <m>]
//   node run.mjs due    [--cases-dir <dir>] [--release]
//   node run.mjs status [--cases-dir <dir>] [--issues <file>] [--json]
//   node run.mjs auto   --run <dir> [--source <repo>] [--cases a,b] [--cases-dir <dir>] [--judge-model <m>] [--max-five-hour <pct>] [--max-weekly <pct>] [--until <time>] [--stop-file <file>]
//   node run.mjs board  [--cases-dir <dir>] [--port <n>]
//   node run.mjs queue  [--source <repo>] [--max-five-hour <pct>] [--max-weekly <pct>] [--cut-off <hh:mm>]
//
// Each command takes only the options on its line, and any other option is a
// usage error that names it. These lines copy the usage lines of COMMANDS,
// which parseArgs reads, and a test holds the two the same.
//
// board, queue and auto read each UAT variable missing from their environment
// from the Windows user environment (user-environment.mjs).
//
// --source defaults to UAT_SOURCE. For init and auto only, --run defaults to
// <UAT_TARGET>/<yyyymmdd>; every other command needs the run folder by name,
// except due, which reads only the case files and the UAT ledger, and with
// --release the release tags of the repo that holds them, and status, which
// reads what due --release reads and prints it as Markdown, or with --json as
// the data the Markdown is rendered from.
//
// auto is the UAT driver (driver.mjs): it runs one UAT batch unattended,
// through the other commands, and resumes the run folder's state, or starts a
// run there from --source. See driver.mjs.
//
// board serves the UAT board (board.mjs) on the loopback address: the state
// `status --json` prints, with each batch's open issue as gh lists them, and
// the runs and the queue under way in UAT_TARGET, with each run's log, and the
// morning review of the unreviewed runs there (review.mjs). From it
// the person starts one batch as an unattended run at a ref, main by default,
// in the queue's worktree, or the queue with no cut-off, and asks the queue to
// stop after the current case. Each is a detached process that outlives it.
// It marks each batch the queue would pass over, with why, and retries one
// whose last run did not pass, as retry does. It needs no --run either.
//
// queue is the UAT queue: it runs every due batch, in the order status gives,
// as an unattended run with the auto of its own worktree at origin/main
// (<UAT_TARGET>/worktree), each in a run folder of its own under UAT_TARGET
// with its log, after resuming each run it cut short. It refuses while another
// unattended run it or the board started is under way, or while an unreviewed
// run exists.
// It passes over a batch whose last run did not pass until that run is
// retried (retry) or one of its cases changes, and it starts no new case past
// --cut-off or while a stop request exists. It needs no --run either.
//
// retry records, in a finished run's folder, that its batch is to run again
// though its last run did not pass.
//
// regrade runs the UAT driver's grade judgement again on a finished step of an
// unattended run, with this checkout's grader, and writes the new grades in
// the step folder beside the old ones. It only reports: the result, state.json
// and the ledger stay as they were, and it works only until the run is
// cleaned. See regrade.mjs.
//
// Everything lives in the run folder, outside this repo, except what a run
// changes in the case files (drift) and the UAT ledger, `ledger.json` beside
// the cases folder, which report updates. The source repo is only ever read:
// its commits are fetched once, into the run's own store.
//
// Exit codes: 0 done, 1 refused or failed (with a JSON message), 2 usage,
// 3 due --release listed a case (with its usual output).

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { refused, serveBoard } from './board.mjs';
import { CUT_OFF, cutOffAt, now, STOP_REASONS, stopReason } from './clock.mjs';
import { CLOSING_FILE, closeStep } from './closing.mjs';
import { auto, needsGitHub, PAUSE_FILE, QUOTA_STOPS, requirePwsh, thresholdsOf } from './driver.mjs';
import { caseFileOf, fingerprint, fixtureFile, readCase, skillFolderOf } from './fingerprint.mjs';
import { git, gitOutput, gitResult, tryGit } from './git.mjs';
import { assertionResultsOf, judgeCriteria, SKIPPED, validateGrades } from './grades.mjs';
import { alive, holderOf, takeHold } from './hold.mjs';
import { readJson, readJsonOrNull, writeJson } from './json-file.mjs';
import { LAUNCH_FILE, launchAuto, launchDetached, LOG_FILE, readLog } from './launch.mjs';
import { logFolder } from './log-folder.mjs';
import { LEFT_RUNNING_FILE, stopProcessesUnder } from './processes.mjs';
import { regrade } from './regrade.mjs';
import { Refused } from './refused.mjs';
import { cites, morningReview, runOrder } from './review.mjs';
import { fillFromUserEnvironment, USER_VARIABLES } from './user-environment.mjs';

const skillDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const kitRoot = join(skillDir, '..', '..', '..').replaceAll('\\', '/');
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;
const EXIT_DUE = 3;

const IDENTITY = { GIT_AUTHOR_NAME: 'uat', GIT_AUTHOR_EMAIL: 'uat@local', GIT_COMMITTER_NAME: 'uat', GIT_COMMITTER_EMAIL: 'uat@local' };

const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

function usage(message) {
  process.stderr.write(`${message}\n`);
  process.exit(EXIT_USAGE);
}

// Options that take no value.
const FLAGS = new Set(['release', 'json']);

// The command's options, from the command line. An option the command does not
// take is a usage error, so a typo is never dropped without a word.
function parseArgs(command, args) {
  const takes = optionsOf(command);
  const options = {};
  let i = 0;
  while (i < args.length) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : null;
    if (name !== null && !takes.includes(name)) usage(`${command} takes no option --${name}: ${usageLine(command)}`);
    if (FLAGS.has(name)) {
      options[name] = true;
      i += 1;
    } else {
      if (name === null || args[i + 1] === undefined) usage(`bad argument: ${args[i]}`);
      options[name] = args[i + 1];
      i += 2;
    }
  }
  return options;
}

const paths = (runDir) => ({
  state: join(runDir, 'state.json'),
  store: join(runDir, 'points.git'),
  steps: join(runDir, 'steps'),
  step: (id) => join(runDir, 'steps', id),
  points: join(runDir, 'points'),
  aw: (id) => join(runDir, 'points', id, 'aw'),
  result: (id) => join(runDir, 'results', `${id}.json`),
  summary: join(runDir, 'summary.md'),
  review: join(runDir, 'review.md'),
});

function loadState(runDir) {
  const { state } = paths(runDir);
  if (!existsSync(state)) throw new Refused(`no run in ${runDir}: run init first`);
  return readJson(state);
}

function init(options) {
  if (!options.source) usage('init needs --source <repo>, or the UAT_SOURCE environment variable');
  requirePwsh();
  const runDir = resolve(options.run);
  const source = realpathSync(options.source);
  const casesDir = resolve(options['cases-dir'] ?? join(skillDir, 'cases'));
  const { state, store } = paths(runDir);
  if (existsSync(state)) throw new Refused(`${runDir} already holds a run`);
  const known = allCaseIds(casesDir);
  const cases = options.cases ? options.cases.split(',') : known;
  // A mistyped id would otherwise surface only when next reaches it, as a crash.
  const unknown = cases.filter((id) => !known.includes(id));
  if (unknown.length > 0) throw new Refused(`no case ${unknown.join(', ')} in ${casesDir}`);
  const kitCommit = git(kitRoot, ['rev-parse', 'HEAD']);
  mkdirSync(store, { recursive: true });
  git(store, ['init', '-q', '--bare', '-b', 'main']);
  git(store, ['fetch', '-q', source, '+refs/heads/*:refs/source/heads/*', '+refs/tags/*:refs/source/tags/*']);
  writeJson(state, { source, casesDir, cases, kitCommit, results: {}, points: {}, drift: {}, createdAt: new Date(now()).toISOString() });
  const dirty = git(kitRoot, ['status', '--porcelain']) !== '';
  const warning = dirty
    ? `the kit checkout has uncommitted changes: the ledger will say this run tested commit ${kitCommit}, which does not hold them`
    : undefined;
  print({ status: 'created', run: runDir, cases: cases.length, kitCommit, ...(warning ? { warning } : {}) });
}

// Every case file in the folder, in the order they declare.
function allCases(casesDir) {
  return readdirSync(casesDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(join(casesDir, name)))
    .sort((a, b) => a.order - b.order);
}

const allCaseIds = (casesDir) => allCases(casesDir).map((uatCase) => uatCase.id);

function resolveInStore(store, ref) {
  for (const candidate of [`refs/source/heads/${ref}`, `refs/source/tags/${ref}`, ref]) {
    const commit = tryGit(store, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]);
    if (commit) return { commit, isBranch: candidate.startsWith('refs/source/heads/') };
  }
  throw new Refused(`no ref or commit named ${ref} in the source repo`);
}

function pointFromRef(store, from) {
  const { commit, isBranch } = resolveInStore(store, from.ref);
  const branch = from.branch ?? (isBranch ? from.ref : 'main');
  if (branch === 'main') return { commit, branch, main: commit };
  const main = from.base
    ? resolveInStore(store, from.base).commit
    : git(store, ['merge-base', commit, 'refs/source/heads/main']);
  return { commit, branch, main };
}

// A clone of the restore point whose origin holds nothing but main at the
// point's base. Remote refs inherited from the source would contaminate the
// case: agents read them and ask about them.
function restore(store, point, stepDir, awCopy) {
  const origin = join(stepDir, 'origin.git');
  const workdir = join(stepDir, 'repo');
  mkdirSync(origin, { recursive: true });
  git(origin, ['init', '-q', '--bare', '-b', 'main']);
  git(store, ['push', '-q', origin, `${point.main}:refs/heads/main`]);
  git(stepDir, ['clone', '-q', origin, workdir]);
  if (point.branch !== 'main') {
    git(store, ['push', '-q', workdir, `${point.commit}:refs/heads/${point.branch}`]);
    git(workdir, ['switch', '-q', point.branch]);
  }
  if (point.snapshot && point.snapshot !== point.commit) {
    git(store, ['push', '-q', workdir, `${point.snapshot}:refs/uat/snapshot`]);
    git(workdir, ['restore', '--source=refs/uat/snapshot', '--worktree', '--', ':/']);
    git(workdir, ['update-ref', '-d', 'refs/uat/snapshot']);
  }
  if (awCopy && existsSync(awCopy)) cpSync(awCopy, join(workdir, '.aw'), { recursive: true });
  return workdir;
}

// Saves the working copy as a restore point without touching it: a continued
// session must find its HEAD, index and uncommitted files as it left them. The
// uncommitted files go in a snapshot commit that no branch points to, and come
// back uncommitted, since whether a skill committed its work is part of a case.
function savePoint(runDir, state, id, workdir) {
  const { store, step, aw } = paths(runDir);
  const index = join(step(id), 'point.index');
  const withIndex = { GIT_INDEX_FILE: index };
  git(workdir, ['read-tree', 'HEAD'], withIndex);
  git(workdir, ['add', '-A'], withIndex);
  const tree = git(workdir, ['write-tree'], withIndex);
  rmSync(index, { force: true });
  const head = git(workdir, ['rev-parse', 'HEAD']);
  const unchanged = tree === git(workdir, ['rev-parse', 'HEAD^{tree}']);
  const snapshot = unchanged ? head : git(workdir, ['commit-tree', tree, '-p', head, '-m', `uat: ${id}`], IDENTITY);
  const branch = tryGit(workdir, ['symbolic-ref', '--short', '-q', 'HEAD']) ?? 'main';
  const main = branch === 'main' ? head : (tryGit(workdir, ['rev-parse', '--verify', '-q', 'refs/heads/main']) ?? head);
  git(workdir, ['push', '-q', store, `${snapshot}:refs/tags/point/${id}`]);
  if (main !== snapshot) git(workdir, ['push', '-q', store, `${main}:refs/tags/point-base/${id}`]);
  const awDir = join(workdir, '.aw');
  if (existsSync(awDir)) cpSync(awDir, aw(id), { recursive: true });
  state.points[id] = { commit: head, snapshot, branch, main };
}

function expand(text, workdir) {
  return text
    .replaceAll('{{SHORT}}', git(workdir, ['rev-parse', '--short', 'HEAD']))
    .replaceAll('{{BRANCH}}', git(workdir, ['branch', '--show-current']));
}

function writeInto(workdir, relative, text) {
  const target = join(workdir, relative);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

function applySetup(casesDir, workdir, setup = []) {
  for (const op of setup) {
    if (op.write !== undefined) {
      writeInto(workdir, op.write, expand(op.text, workdir));
    } else if (op.copy !== undefined) {
      writeInto(workdir, op.to, expand(readFileSync(fixtureFile(casesDir, op.copy), 'utf8'), workdir));
    } else if (op.replace !== undefined) {
      const file = join(workdir, op.replace);
      const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const pattern = new RegExp(op.pattern, 'gm');
      if (!pattern.test(before)) throw new Refused(`setup: "${op.pattern}" not found in ${op.replace}`);
      writeFileSync(file, before.replace(new RegExp(op.pattern, 'gm'), op.with));
    } else if (op.delete !== undefined) {
      const target = join(workdir, op.delete);
      if (!existsSync(target)) throw new Refused(`setup: ${op.delete} not found`);
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } else if (op.commit !== undefined) {
      git(workdir, ['add', '-A']);
      git(workdir, ['commit', '-q', '-m', op.commit], IDENTITY);
    } else if (op.remote !== undefined) {
      git(workdir, ['remote', 'set-url', 'origin', op.remote]);
    } else {
      throw new Refused(`setup: unknown operation ${JSON.stringify(op)}`);
    }
  }
}

function loadCase(state, id) {
  return readCase(state.casesDir, id);
}

const nextId = (state) => state.cases.find((id) => !state.results[id]);

// The case session loads the kit from this checkout, never from an installed
// copy or a marketplace the source repo's settings name: the run grades the
// code under test, and a path in those settings is only valid on one machine.
function briefing(runDir, uatCase, step, stepDir, resumed) {
  const claude = `claude${step.continues ? ' --continue' : ''} --plugin-dir "${kitRoot}"`;
  const shell = [`cd "${step.workdir}"`, ...(uatCase.shell ?? []), claude];
  return {
    status: 'ready',
    case: uatCase.id,
    title: uatCase.title,
    stepDir,
    workdir: step.workdir,
    startedAt: step.startedAt,
    resumed,
    paste: { shell, command: uatCase.command.replaceAll('{{RUN}}', runDir) },
    answers: uatCase.answers ?? [],
    turns: uatCase.turns ?? [],
  };
}

function startWorkdir(runDir, state, uatCase, stepDir) {
  const { store, step: stepOf, aw } = paths(runDir);
  if (uatCase.continues) {
    const earlier = join(stepOf(uatCase.continues), 'step.json');
    if (!existsSync(earlier)) return { blocked: uatCase.continues };
    return { workdir: readJson(earlier).workdir, continues: true };
  }
  const { from } = uatCase;
  if (from.case && !state.points[from.case]) return { blocked: from.case };
  const point = from.case ? state.points[from.case] : pointFromRef(store, from);
  mkdirSync(stepDir, { recursive: true });
  try {
    const workdir = realpathSync(restore(store, point, stepDir, from.case ? aw(from.case) : null));
    applySetup(state.casesDir, workdir, uatCase.setup);
    return { workdir, continues: false };
  } catch (error) {
    rmSync(stepDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // so next can retry
    throw error;
  }
}

function next(options) {
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const id = nextId(state);
  if (!id) return print({ status: 'done' });
  const uatCase = loadCase(state, id);
  const stepDir = paths(runDir).step(id);
  const stepFile = join(stepDir, 'step.json');
  if (existsSync(stepFile)) return print(briefing(runDir, uatCase, readJson(stepFile), stepDir, true));

  const { workdir, continues, blocked } = startWorkdir(runDir, state, uatCase, stepDir);
  if (blocked) return print({ status: 'blocked', case: id, title: uatCase.title, needs: blocked });
  mkdirSync(stepDir, { recursive: true });
  const step = { case: id, workdir, startedAt: new Date(now()).toISOString(), continues };
  writeJson(stepFile, step);
  print(briefing(runDir, uatCase, step, stepDir, false));
}

function frontmatterOf(text) {
  const block = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  return Object.fromEntries(block.split('\n').map((line) => line.split(/:\s*/, 2)).filter(([, value]) => value !== undefined));
}

// A * in the last path segment means the last file in name order, the rule
// the kit uses for its dated reports. The result may not exist.
function locate(workdir, relative) {
  if (!relative.includes('*')) return join(workdir, relative);
  const folder = join(workdir, dirname(relative));
  const pattern = new RegExp(`^${relative.split('/').pop().split('*').map(escapeRegExp).join('.*')}$`);
  const matches = existsSync(folder) ? readdirSync(folder).filter((name) => pattern.test(name)).sort() : [];
  return join(folder, matches.at(-1) ?? relative.split('/').pop());
}

const escapeRegExp = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

function checkFile(workdir, assertion) {
  const file = locate(workdir, assertion.file);
  if (assertion.exists === false) return existsSync(file) ? 'the file exists' : null;
  if (!existsSync(file)) return 'the file does not exist';
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (assertion.matches) {
    const found = text.match(new RegExp(assertion.matches, 'gm'))?.length ?? 0;
    if (assertion.count === undefined ? found === 0 : found !== assertion.count) {
      return `found ${found} matches of /${assertion.matches}/${assertion.count === undefined ? '' : `, expected ${assertion.count}`}`;
    }
  }
  for (const [key, expected] of Object.entries(assertion.frontmatter ?? {})) {
    const actual = frontmatterOf(text)[key];
    if (actual !== expected) return `${key} is ${actual}, expected ${expected}`;
  }
  return null;
}

function checkCommand(workdir, assertion) {
  const result = spawnSync(assertion.run.replaceAll('{{KIT}}', kitRoot), { cwd: workdir, shell: true, encoding: 'utf8', windowsHide: true });
  const output = `${result.stdout}${result.stderr}`.trim().slice(-400);
  if (result.status !== (assertion.exit ?? 0)) return `exit ${result.status}: ${output}`;
  if (assertion.stdout && !new RegExp(assertion.stdout, 'm').test(result.stdout.trim())) return `no match for /${assertion.stdout}/ in: ${output}`;
  return null;
}

function runAssertions(workdir, assertions) {
  return assertions.filter((a) => !a.judge).map((a) => {
    const detail = a.run ? checkCommand(workdir, a) : checkFile(workdir, a);
    return { name: a.name ?? a.run ?? a.file, ok: detail === null, ...(detail === null ? {} : { detail }) };
  });
}

// The step under way, or a refusal when none has been started.
function currentStep(runDir, state) {
  const id = nextId(state);
  const stepDir = id ? paths(runDir).step(id) : null;
  if (!stepDir || !existsSync(join(stepDir, 'step.json'))) throw new Refused('no step under way: run next first');
  return { id, stepDir, step: readJson(join(stepDir, 'step.json')), uatCase: loadCase(state, id) };
}

const loadChecks = (stepDir) => {
  const file = join(stepDir, 'checks.json');
  return existsSync(file) ? readJson(file) : { turns: {} };
};

function check(options) {
  const runDir = resolve(options.run);
  const { id, stepDir, step, uatCase } = currentStep(runDir, loadState(runDir));
  const turn = options.turn;
  const assertions = turn ? (uatCase.turns?.[Number(turn) - 1]?.assertions ?? []) : (uatCase.assertions ?? []);
  const results = runAssertions(step.workdir, assertions);
  const checks = loadChecks(stepDir);
  if (turn) checks.turns[turn] = results;
  else checks.final = results;
  writeJson(join(stepDir, 'checks.json'), checks);
  print({
    case: id,
    ...(turn ? { turn: Number(turn) } : {}),
    results,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    judge: judgeCriteria(assertions),
  });
}

function record(options) {
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const { id, stepDir, step, uatCase } = currentStep(runDir, state);
  const reply = readJson(options.grades);
  const checks = loadChecks(stepDir);
  if (!checks.final) throw new Refused('run check before record');
  const assertionResults = assertionResultsOf(checks);
  const grades = validateGrades(reply, uatCase, assertionResults, checks);

  const keepsPoint = grades.verdict === 'Pass' || options['keep-point'] === 'yes';
  if (keepsPoint) savePoint(runDir, state, id, step.workdir);
  const findings = { skill: [], environment: [] };
  for (const finding of grades.findings ?? []) (finding.kind === 'environment' ? findings.environment : findings.skill).push(finding.text);
  // What the case was and which kit ran it, as the ledger records them: a run
  // resumed after its case files or the kit checkout moved reads them anew.
  const ran = { fingerprint: fingerprint(state.casesDir, id), kitCommit: git(kitRoot, ['rev-parse', 'HEAD']) };
  const result = { case: id, verdict: grades.verdict, line: grades.line, assertions: assertionResults, judge: grades.judge, findings, point: keepsPoint, ...ran };
  mkdirSync(join(runDir, 'results'), { recursive: true });
  writeJson(paths(runDir).result(id), result);
  state.results[id] = { verdict: grades.verdict, line: grades.line };
  writeJson(paths(runDir).state, state);
  print({ status: 'recorded', case: id, verdict: grades.verdict, point: keepsPoint });
}

function skip(options) {
  if (!options.reason) usage('skip needs --reason <text>');
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const id = nextId(state);
  if (!id) throw new Refused('nothing left to skip');
  state.results[id] = { verdict: SKIPPED, line: options.reason };
  writeJson(paths(runDir).state, state);
  print({ status: 'skipped', case: id });
}

// Deletes each target, and returns the ones it could not delete, with why: a
// case session still open holds its working copy on some systems.
function deleteAll(targets) {
  const failed = [];
  for (const target of targets) {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      failed.push(`${target} (${error.code})`);
    }
  }
  return failed;
}

// Discards a case's step (its working copy, result and session pick) and the
// restore point it left, so next restores it fresh from the restore point it
// starts from. A session cannot be replayed half-way, so a case that continues
// one resets its chain back to the case that restored the working copy. Every
// case that has started in that working copy goes too, since it continued a
// session that no longer exists. Every other case keeps its result and restore
// point.
function reset(options) {
  if (!options.case) usage('reset needs --case <id>');
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const id = options.case;
  if (!state.cases.includes(id)) throw new Refused(`no case ${id} in this run`);
  const { store, step, aw, result } = paths(runDir);
  const started = (caseId) => state.results[caseId] !== undefined || existsSync(step(caseId));
  if (!started(id)) throw new Refused(`${id} has not started: next restores it fresh as it is`);
  const continuesOf = new Map(state.cases.map((caseId) => [caseId, loadCase(state, caseId).continues]));
  // The case that restored the working copy a case runs in.
  const restorerOf = (caseId) => {
    const seen = [caseId];
    for (let at = continuesOf.get(caseId); continuesOf.has(at) && !seen.includes(at); at = continuesOf.get(at)) seen.push(at);
    return seen.at(-1);
  };
  const restorer = restorerOf(id);
  const ids = state.cases.filter((caseId) => started(caseId) && restorerOf(caseId) === restorer);
  const failed = [];
  for (const caseId of ids) {
    for (const tag of [`point/${caseId}`, `point-base/${caseId}`]) tryGit(store, ['update-ref', '-d', `refs/tags/${tag}`]);
    delete state.results[caseId];
    delete state.points[caseId];
    const left = deleteAll([result(caseId), dirname(aw(caseId)), step(caseId)]);
    if (left.length > 0) failed.push({ caseId, left });
  }
  // How many times each case was reset, a reason the morning review opens it:
  // counted once the reset is done, so a reset run again after a folder it
  // could not delete counts once. Until then the cases it reset wait in
  // resetsPending, since the reset run again sees only those left started.
  const reset = [...new Set([...(state.resetsPending ?? []), ...ids])];
  if (failed.length === 0) {
    state.resets ??= {};
    for (const caseId of reset) state.resets[caseId] = (state.resets[caseId] ?? 0) + 1;
    delete state.resetsPending;
  } else {
    state.resetsPending = reset;
  }
  writeJson(paths(runDir).state, state);
  // A step folder left behind still counts as started, so that reset can run again.
  if (failed.length > 0) {
    const left = failed.flatMap((f) => f.left).join(', ');
    throw new Refused(`could not delete: ${left}: close the case session and run reset --case ${failed[0].caseId} again`);
  }
  print({ status: 'reset', case: id, reset: ids });
}

function drift(options) {
  for (const required of ['when', 'intent', 'reason']) if (!options[required]) usage(`drift needs --${required}`);
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const { id, uatCase } = currentStep(runDir, state);
  uatCase.answers ??= [];
  if (!uatCase.answers.some((a) => a.when === options.when)) {
    uatCase.answers.push({ when: options.when, intent: options.intent, reason: options.reason, drift: true });
    writeJson(join(state.casesDir, `${id}.json`), uatCase);
    state.drift[id] = (state.drift[id] ?? 0) + 1;
    writeJson(paths(runDir).state, state);
  }
  print({ status: 'drift-recorded', case: id });
}

function reportLine(state, uatCase) {
  const result = state.results[uatCase.id];
  if (!result) return `- Not run: ${uatCase.title}`;
  const count = state.drift[uatCase.id] ?? 0;
  const added = count === 0 ? '' : ` (${count} question${count === 1 ? '' : 's'} not in the case, added)`;
  const text = `${result.line}${added}`;
  if (result.verdict === 'Pass' || result.verdict === SKIPPED) return `- ${result.verdict}: ${uatCase.title}: ${text}`;
  return `- **${result.verdict}: ${uatCase.title}**: ${text}`;
}

// The review of the run, for the person who checks its grades before they
// commit the ledger: each case's verdict and line, its assertions, every
// criterion with its result and evidence, and the findings. It holds only what
// record saved, so no quota or cost figure.
function reviewOf(runDir, state) {
  const sections = state.cases.map((id) => {
    const uatCase = loadCase(state, id);
    const outcome = state.results[id];
    const file = paths(runDir).result(id);
    const lines = [`## ${uatCase.title}`, '', `Case \`${id}\`. Verdict: **${outcome?.verdict ?? SKIPPED}**.`, '', outcome?.line ?? 'The run never reached this case.'];
    if (!existsSync(file)) return lines.join('\n');
    const result = readJson(file);
    const list = (title, items) => (items.length === 0 ? [] : ['', `${title}:`, '', ...items]);
    lines.push(
      ...list('Assertions', result.assertions.map((a) => `- ${a.ok ? 'pass' : 'fail'}: ${a.name}${a.detail ? `: ${a.detail}` : ''}`)),
      ...list('Criteria', result.judge.map((g) => `- ${g.result}: ${g.criterion}\n  Evidence: ${g.evidence}`)),
      ...list('Findings', [...result.findings.skill.map((f) => `- Skill defect: ${f}`), ...result.findings.environment.map((f) => `- Environment problem: ${f}`)]),
    );
    return lines.join('\n');
  });
  return `# Review of the UAT run\n\nCheck each grade against its evidence before committing the ledger: no Pass reaches it unreviewed.\n\n${sections.join('\n\n')}\n`;
}

const ledgerFile = (casesDir) => join(skillFolderOf(casesDir), 'ledger.json');
function loadLedger(casesDir) {
  const file = ledgerFile(casesDir);
  return existsSync(file) ? readJson(file) : {};
}

// One entry per case with a result in this run, with the fingerprint and the
// kit commit record saved with its result, or for a result saved without them,
// the case as it is now and the commit init recorded. A skipped case keeps the
// entry an earlier run left, and so does every case outside this run.
function writeLedger(runDir, state, issue) {
  const file = ledgerFile(state.casesDir);
  const ledger = loadLedger(state.casesDir);
  for (const id of state.cases) {
    const result = state.results[id];
    if (!result || result.verdict === SKIPPED) continue;
    const saved = readJsonOrNull(paths(runDir).result(id)) ?? {};
    const entry = {
      verdict: result.verdict,
      fingerprint: saved.fingerprint ?? fingerprint(state.casesDir, id),
      kitCommit: saved.kitCommit ?? state.kitCommit,
      date: state.createdAt,
    };
    ledger[id] = issue === undefined ? entry : { ...entry, issue };
  }
  writeJson(file, Object.fromEntries(Object.entries(ledger).sort(([a], [b]) => (a < b ? -1 : 1))));
}

function report(options) {
  if (options.issue !== undefined && !/^[1-9]\d*$/.test(options.issue)) usage('report --issue takes the number of the issue that reports the run');
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const groups = new Map();
  for (const id of state.cases) {
    const uatCase = loadCase(state, id);
    if (!groups.has(uatCase.group)) groups.set(uatCase.group, []);
    groups.get(uatCase.group).push(reportLine(state, uatCase));
  }
  const text = `${[...groups].map(([group, lines]) => `**${group}**\n\n${lines.join('\n')}\n`).join('\n')}`;
  writeFileSync(paths(runDir).summary, text);
  writeFileSync(paths(runDir).review, reviewOf(runDir, state));
  writeLedger(runDir, state, options.issue === undefined ? undefined : Number(options.issue));
  process.stdout.write(text);
}

// The id of the case whose restore point or session a case starts from, if any.
const startsFrom = (uatCase) => uatCase.continues ?? uatCase.from?.case;

// Why the ledger holds no passing run for what the case holds now, or null.
// With a release date, a pass is also due unless it is dated on or after it.
function ownReason(casesDir, entry, id, releaseDate) {
  if (!entry) return 'new';
  if (entry.fingerprint !== fingerprint(casesDir, id)) return 'changed';
  if (entry.verdict !== 'Pass') return 'not-passed';
  if (releaseDate && !(new Date(entry.date) >= releaseDate)) return 'before-release';
  return null;
}

// The most recently dated vX.Y.Z tag in the repo that holds the cases folder,
// as its name and date, or null when it has none: an annotated tag's tagger
// date, a lightweight tag's commit date. Dates, not commit ancestry, so a
// squash merge does not hide a pass.
function latestRelease(casesDir) {
  const tags = git(casesDir, ['for-each-ref', '--sort=-creatordate', '--format=%(refname:strip=2) %(creatordate:iso-strict)', 'refs/tags/v*']);
  const latest = tags
    .split('\n')
    .map((line) => line.split(' '))
    .find(([name]) => /^v\d+\.\d+\.\d+$/.test(name));
  return latest ? { name: latest[0], date: new Date(latest[1]) } : null;
}

// What is due, from the state of UAT: each due case with its reason, then the
// batches and the assisted runs, each listed where its first due case is, and
// each run's due cases by id.
function due(options) {
  const casesDir = resolve(options['cases-dir'] ?? join(skillDir, 'cases'));
  const state = uatState(casesDir, { release: options.release ? latestRelease(casesDir) : null });
  const position = new Map(state.due.map((entry, index) => [entry.case, index]));
  const firstDue = (run) => Math.min(...run.due.map((entry) => position.get(entry.case)));
  const inDueOrder = (runs) => [...runs].sort((a, b) => firstDue(a) - firstDue(b));
  const ids = (run) => run.due.map((entry) => entry.case);
  print({
    due: state.due,
    batches: inDueOrder(state.batches).map((batch) => ({ cases: batch.cases, due: ids(batch), paste: batch.paste })),
    assisted: inDueOrder(state.assisted).map((group) => ({
      cases: group.cases,
      due: ids(group),
      paste: group.paste,
      assisted: group.due.map((entry) => ({ case: entry.case, reason: entry.assisted })),
    })),
  });
  // The release gate: tagging waits until every case has passed since the last release.
  if (options.release && state.due.length > 0) process.exitCode = EXIT_DUE;
}

const AUTO = 'node .claude/skills/uat/scripts/run.mjs auto';
const AUTO_LINE = `${AUTO} --run <run> --source <clone>`;

// The state of UAT, as data: the one derivation that `due` prints and `status`
// renders. With a release, a pass dated before it is due too. With issues, as
// `gh issue list --json number,title,body` prints them, each run names the
// oldest open "UAT batch" issue that tracks it, as a list of one, or none;
// without, its tracking is null.
//
// - due: each due case and its reason, in case order.
// - gate: 'clear' when no case is due, else 'closed'.
// - batches and assisted: the runs, in run order (the order of their first
//   case). Each has its cases, its due cases with their reasons (and, for one
//   that did not pass, its last run; for an assisted run, why it needs a
//   person), the cases it runs too for the restore points they start from,
//   its --cases list and the line that starts it. A batch says too whether it
//   needs UAT_GH_TOKEN, and as failedRun, its last run when that run did not
//   pass and none of the cases it ran has changed since (its date, its issue
//   and the cases that did not pass), or null: the UAT queue passes over such
//   a batch until that run is retried.
// - passed: each case with a Pass for what it holds now, with that run.
function uatState(casesDir, { release = null, issues = null } = {}) {
  const releaseDate = release?.date ?? null;
  const ledger = loadLedger(casesDir);
  const cases = allCases(casesDir);
  const byId = new Map(cases.map((uatCase) => [uatCase.id, uatCase]));
  const reasons = new Map();
  const reasonOf = (id) => {
    if (!reasons.has(id)) {
      reasons.set(id, null); // a chain that loops back cannot recurse forever
      const start = startsFrom(byId.get(id));
      const startIsDue = byId.has(start) && reasonOf(start) !== null;
      reasons.set(id, ownReason(casesDir, ledger[id], id, releaseDate) ?? (startIsDue ? 'upstream-due' : null));
    }
    return reasons.get(id);
  };
  const dueCases = cases.filter((uatCase) => reasonOf(uatCase.id) !== null);
  const chains = new Map(dueCases.map((uatCase) => [uatCase.id, chainOf(byId, uatCase)]));
  // A case that starts from an assisted case runs only with a person too: a
  // batch cannot hold the case it needs the restore point or session of.
  const assistedOn = (uatCase) => chains.get(uatCase.id).find((member) => member.assisted !== undefined);
  const assistedWhy = (uatCase) => {
    const assistedCase = assistedOn(uatCase);
    return assistedCase === uatCase ? uatCase.assisted : `starts from ${assistedCase.id}: ${assistedCase.assisted}`;
  };
  // The run a ledger entry records, as its date and the issue that reports it.
  const ledgerRun = (entry) => ({ date: entry.date, ...(entry.issue === undefined ? {} : { issue: entry.issue }) });
  // A case that did not pass names its last run, so whoever runs it again
  // finds why in that run's issue. Every other reason says all there is.
  const dueEntry = (id) => {
    const reason = reasonOf(id);
    return { case: id, reason, ...(reason === 'not-passed' ? { lastRun: ledgerRun(ledger[id]) } : {}) };
  };
  const runFields = (batch, command) => ({
    cases: batch.cases,
    runsToo: batch.cases.filter((id) => !batch.due.includes(id)),
    paste: batch.paste,
    line: `${command} ${batch.paste}`,
    // The oldest issue that tracks it: any other is a duplicate, which the
    // board's issue step names.
    tracking: issues ? trackingIssues(issues, batch.cases).slice(0, 1) : null,
  });
  const orderOf = (batch) => byId.get(batch.cases[0]).order;
  const inRunOrder = (list) => [...list].sort((a, b) => orderOf(a) - orderOf(b));
  // A case that continues a case no file holds has nothing of it to reach GitHub with.
  const needsToken = (batch) => batch.cases.some((id) => needsGitHub((caseId) => byId.get(caseId) ?? { id: caseId }, byId.get(id)));
  // The batch's last run, when it did not pass and the fingerprint of each
  // case it ran is still the one its ledger entry holds: the latest run that
  // left a due case of the batch not passed, the cases of the batch whose
  // entries it left being the ones it ran. A commit to main alone changes no
  // fingerprint, so it leaves the run as it is.
  const failedRun = (batch) => {
    const notPassed = batch.due.filter((id) => reasonOf(id) === 'not-passed');
    if (notPassed.length === 0) return null;
    const date = notPassed.map((id) => ledger[id].date).reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));
    const ran = batch.cases.filter((id) => ledger[id]?.date === date);
    if (ran.some((id) => ledger[id].fingerprint !== fingerprint(casesDir, id))) return null;
    const failed = ran.filter((id) => ledger[id].verdict !== 'Pass');
    return { ...ledgerRun(ledger[failed[0]]), cases: failed };
  };
  const batches = inRunOrder(batchesOf(chains, dueCases.filter((uatCase) => !assistedOn(uatCase)))).map((batch) => ({
    ...runFields(batch, AUTO_LINE),
    due: batch.due.map(dueEntry),
    needsToken: needsToken(batch),
    failedRun: failedRun(batch),
  }));
  const assisted = inRunOrder(batchesOf(chains, dueCases.filter(assistedOn))).map((group) => ({
    ...runFields(group, '/uat <clone>'),
    due: group.due.map((id) => ({ ...dueEntry(id), assisted: assistedWhy(byId.get(id)) })),
  }));
  return {
    release: release ? { name: release.name, date: release.date.toISOString() } : null,
    cases: cases.length,
    due: dueCases.map((uatCase) => ({ case: uatCase.id, reason: reasonOf(uatCase.id) })),
    gate: dueCases.length === 0 ? 'clear' : 'closed',
    batches,
    assisted,
    passed: cases.filter((uatCase) => reasonOf(uatCase.id) === null).map((uatCase) => ({ case: uatCase.id, ...ledgerRun(ledger[uatCase.id]) })),
  };
}

// A batch is known by its first case, the one its other cases start from, so
// a batch issue tracks a batch when it is open, its title starts "UAT batch"
// and its body names a --cases list that starts with the batch's first case,
// whatever its length or its other cases: a retry runs fewer or more of them.
// A list is named on a line of its own, as the batch issues do in their
// `text` block, in backticks or not, or after `--cases`; a case id in a
// sentence names no list. The issues come oldest first: the first is the
// batch's issue, and any other one tracking it a duplicate.
function trackingIssues(issues, ids) {
  if (ids.length === 0) return [];
  return issues
    .filter((issue) => (issue.state ?? 'OPEN').toUpperCase() === 'OPEN' && /^UAT batch\b/i.test(issue.title ?? ''))
    .filter((issue) => firstCasesNamed(issue.body ?? '').has(ids[0]))
    .map((issue) => issue.number)
    .sort((a, b) => a - b);
}

// The first case of each --cases list `body` names, as trackingIssues reads them.
function firstCasesNamed(body) {
  const text = body.replace(/\r\n/g, '\n');
  const onALine = [...text.matchAll(/^[ \t]*`?([^\s,`]+)(?:,[^\s,`]+)*`?[ \t]*$/gm)].map(([, first]) => first);
  // A list after --cases may end a sentence.
  const afterFlag = [...text.matchAll(/--cases[ \t]+([^\s,`]+)/g)].map(([, first]) => first.replace(/[.;:)]+$/, ''));
  return new Set([...onALine, ...afterFlag]);
}

const plural = (count, noun, many = `${noun}s`) => `${count} ${count === 1 ? noun : many}`;

// The state of UAT at the latest release tag, so the same cases are due as in
// `due --release`, for the status issue, with the commit it was built from: as
// Markdown, or with --json as the data the Markdown is rendered from. It holds no path outside the repo and no quota
// figure, as the ledger does not. --issues names a file of issues, as `gh
// issue list --json number,title,body` prints them, to find each batch's issue
// in: an issue with a `state` other than open is left out.
function status(options) {
  const casesDir = resolve(options['cases-dir'] ?? join(skillDir, 'cases'));
  const state = stateAtCommit(casesDir, options.issues ? readJson(options.issues) : null);
  if (options.json) print(state);
  else process.stdout.write(statusMarkdown(state));
}

// The state of UAT at the latest release tag, with the commit of the repo that
// holds the cases: what `status` prints and the board serves.
const stateAtCommit = (casesDir, issues) => ({
  commit: git(casesDir, ['rev-parse', 'HEAD']),
  ...uatState(casesDir, { release: latestRelease(casesDir), issues }),
});

// Each run under way among the run folders directly in `target`, oldest
// first: a folder whose state.json holds a case without a result. For each,
// the case it is on (current) and whether its step has started, the verdicts
// so far, with the count of assertions each passed and failed when results/
// holds its result (a skipped case has none), and the cases left after it.
// The commands write these files in place, so the board may read one half
// written: a run folder whose state.json it cannot read is left out of that
// read, and a result it cannot read gives its verdict without the counts.
function runsUnderWay(target) {
  if (!target) return [];
  return runFolders(target)
    .map(runUnderWay)
    .filter((run) => run !== null)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

// The folders directly in `target`, where run folders are, none when it does
// not exist.
function runFolders(target) {
  if (!existsSync(target)) return [];
  return readdirSync(target, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(target, entry.name));
}

// The run in `runDir` as runsUnderWay lists it, or null when the folder holds
// no run under way, or none the board can read.
function runUnderWay(runDir) {
  const { state: stateFile, step, result } = paths(runDir);
  const state = readJsonOrNull(stateFile);
  if (!Array.isArray(state?.cases) || typeof state.results !== 'object' || state.results === null) return null;
  const [current, ...left] = state.cases.filter((id) => !state.results[id]);
  if (current === undefined) return null;
  const verdicts = state.cases.filter((id) => state.results[id]).map((id) => {
    const { verdict, line } = state.results[id];
    const assertions = readJsonOrNull(result(id))?.assertions;
    if (!Array.isArray(assertions)) return { case: id, verdict, line };
    return { case: id, verdict, line, assertions: { passed: assertions.filter((a) => a.ok).length, failed: assertions.filter((a) => !a.ok).length } };
  });
  const launched = readJsonOrNull(join(runDir, LAUNCH_FILE));
  const running = launched !== null && launched.endedAt === undefined && alive(launched.pid);
  return {
    run: basename(runDir),
    folder: runDir,
    createdAt: state.createdAt,
    cases: state.cases.length,
    current: { case: current, started: existsSync(join(step(current), 'step.json')) },
    verdicts,
    left,
    by: launched?.by ?? null,
    ref: launched?.ref ?? null,
    alive: running,
    ...pauseOf(runDir, launched, running),
  };
}

// A path as a command line takes it: in double quotes when it holds a space.
const quoted = (path) => (/\s/.test(path) ? `"${path}"` : path);

// The pause on the quota the run in `runDir` is in, as the UAT driver records
// it (PAUSE_FILE): `waiting`, until when and before what, while its process
// waits for the five-hour window to reset, and `stopped`, why, where, when and
// when the window resets, once it stopped at the weekly threshold or on a
// rate-limit error, with how it resumes: the next queue resumes a run it
// started, and `auto --run` any other. Each is null when the run is in no
// such pause.
function pauseOf(runDir, launched, running) {
  const pause = readJsonOrNull(join(runDir, PAUSE_FILE));
  const waiting = pause?.reason === 'five-hour' && alive(pause.pid) ? { until: pause.until, what: pause.what } : null;
  if (!QUOTA_STOPS.includes(pause?.reason) || running) return { waiting, stopped: null };
  const resume = launched?.by === 'queue' ? { by: 'queue' } : { by: 'auto', line: `node .claude/skills/uat/scripts/run.mjs auto --run ${quoted(runDir)}` };
  return { waiting, stopped: { reason: pause.reason, what: pause.what, at: pause.at, resetsAt: pause.resetsAt ?? null, resume } };
}

// The UAT board: a page on the loopback address, on --port or a free port,
// that shows the state of UAT as `status` derives it, with each batch the
// queue would pass over and why (markPassedOver), the runs under way in
// UAT_TARGET and the queue under way there, and starts runs: one batch at a
// ref, or the UAT queue. It prints its address and serves until it is
// stopped. Its endpoints:
//
//   GET  /api/state   the state, with each batch's auto line naming the run
//                     folder a start would make, and the settings a real run
//                     reads, each set or not, never their values
//   POST /api/start   { cases: "a,b", ref?: "main" }: one batch, as an unattended run
//   POST /api/queue   {}: the UAT queue, with no cut-off
//   POST /api/stop    {}: the queue under way stops after the current case
//   POST /api/retry   { cases: "a,b" }: the batch, which the queue passes over
//                     as its last run did not pass, is retried (retry), so
//                     the next queue runs it
//   GET  /api/log     ?run=<run folder name>&from=<byte>: a run's log from there,
//                     or with ?queue=yes instead of run, the queue's own log
//   GET  /api/review  the morning review: each unreviewed run that closes on
//                     the board with its cases, sorted (review.mjs), and apart
//                     the ones closed elsewhere, against origin/main, fetched,
//                     or the one fetched last when origin cannot be reached
//   POST /api/close   { step, confirm?, links?, run? }: a step that closes the
//                     review, from the batch issues to the pull request and
//                     clean (closing.mjs), in two calls: what it would run,
//                     then, with the confirmation of that, running it
//
// Each run it starts is a detached process whose output goes to the log in
// its run folder, and the queue's to queue.log in UAT_TARGET, so that each
// outlives the board.
async function board(options) {
  const port = options.port ?? '0';
  if (!/^\d+$/.test(port) || Number(port) > 65535) usage(`board --port takes a port number, or 0 for a free one, not ${port}`);
  const casesDir = resolve(options['cases-dir'] ?? join(skillDir, 'cases'));
  const { lookUp: lookUpIssues, cached: cachedIssues } = openIssues(git(casesDir, ['rev-parse', '--show-toplevel']));
  // The clone a copied /uat or auto line names: UAT_SOURCE, or a placeholder to fill in.
  const source = process.env.UAT_SOURCE;
  const clone = source ? quoted(source) : '<clone>';
  const withUatLine = (run) => ({ ...run, uat: `/uat ${clone} ${run.paste}` });
  const target = process.env.UAT_TARGET ? resolve(process.env.UAT_TARGET) : null;
  // A batch's auto line names the run folder the board would make for it now,
  // or where it goes under UAT_TARGET while that is not set.
  const runFolderOf = (batch) => (target ? quoted(nextRunFolder(target, batch)) : `<UAT_TARGET>/${today()}-${batch.cases[0]}`);
  const withAutoLine = (batch) => ({ ...batch, line: `${AUTO} --run ${runFolderOf(batch)} --source ${clone} ${batch.paste}` });
  const readState = () => {
    const { issues, error } = lookUpIssues();
    const state = stateAtCommit(casesDir, issues);
    const marked = markPassedOver(target, state);
    return {
      ...state,
      batches: marked.batches.map(withUatLine).map(withAutoLine),
      assisted: marked.assisted.map(withUatLine),
      // The settings a real run reads, each set or not, and why the board
      // refuses a start for them, or null. No value: a threshold or the token
      // stays out of every answer. The folders the lines name, which the runs
      // show already, are the exception.
      settings: {
        set: Object.fromEntries(USER_VARIABLES.map((name) => [name, Boolean(process.env[name])])),
        source: source || null,
        target,
        refusal: settingsRefusal(target),
      },
      ...(error === undefined ? {} : { issuesError: error }),
      runs: target ? runsUnderWay(target) : [],
      reported: reportedRuns(target),
      closed: closedRuns(target),
      queue: target ? queueUnderWay(target) : null,
      queueLog: target !== null && existsSync(join(target, QUEUE_LOG)),
    };
  };
  const endpoints = {
    'GET /api/state': readState,
    'POST /api/start': (body) => startBatch(target, body),
    'POST /api/queue': () => startQueue(target),
    'POST /api/stop': () => requestStop(target),
    'POST /api/retry': (body) => retryBatch(target, stateAtCommit(casesDir, null), body),
    'GET /api/log': (query) => runLog(target, query),
    'GET /api/review': () => reviewUnreviewed(target),
    'POST /api/close': (body) => closeStep({ night: () => closingNight(target, cachedIssues()), closedRun: (name) => closedRun(target, name) }, body),
  };
  print({ status: 'listening', url: await serveBoard({ port: Number(port), endpoints }) });
}

// The queue under way in `target`, or null: its process, when it started,
// whether a stop request waits for it, and its log when the board started it.
function queueUnderWay(target) {
  const held = queueHold(target);
  if (!held) return null;
  return { pid: held.pid, startedAt: held.startedAt, stopRequested: existsSync(join(target, STOP_FILE)), log: join(target, QUEUE_LOG) };
}

// The settings the board needs before it starts a run for `command`, auto or
// queue: UAT_TARGET, UAT_SOURCE and both quota thresholds, which the run reads
// from the environment the board passes on. Throws why, when one is missing
// or holds no percent.
function checkSettings(target, command) {
  if (!target) throw new Refused('the board starts a run only with UAT_TARGET set, where its run folder and the queue\'s worktree go: set it, and start the board again');
  if (!process.env.UAT_SOURCE) throw new Refused('the board starts a run only with UAT_SOURCE set, the scratch app\'s clone: set it, and start the board again');
  thresholdsOf({}, command);
}

// Why the board refuses to start any run for its settings alone, as
// checkSettings says it, or null.
function settingsRefusal(target) {
  try {
    checkSettings(target, 'auto');
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.message;
    throw error;
  }
}

// What the board needs before it starts a run for `command`, auto or queue:
// its settings (checkSettings), and nothing under way in `target`.
function readyToStart(target, command) {
  checkSettings(target, command);
  mkdirSync(target, { recursive: true });
  const inWay = inTheWay(target);
  if (inWay) throw new Refused(`${inWay}: two UAT drivers never share the worktree or the quota, so start it once that ends`);
}

// A case id, and a branch or tag name, as the board takes them: nothing git
// or a command line could read as an option or a path out of its folder.
const CASE_ID = /^[A-Za-z0-9][\w.-]*$/;
const REF_NAME = /^(?!.*\.\.)[A-Za-z0-9][\w./-]*$/;

// The commit of `ref` on origin, fetched into this checkout's repo, or a
// refusal when origin has no such ref.
function fetchRef(ref) {
  const fetched = gitResult(kitRoot, ['fetch', '-q', 'origin', ref]);
  if (fetched.status !== 0) throw new Refused(`origin has no ref ${ref}, so no run started: push it there first (${fetched.stderr.trim()})`);
  return git(kitRoot, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
}

// The batch a board request names as "cases", its --cases list, as a string
// such as "a,b" or a list of case ids: the ids, or a refusal that names the
// request, `what`.
function casesOf(body, what) {
  const cases = typeof body.cases === 'string' ? body.cases.split(',') : body.cases;
  if (!Array.isArray(cases) || cases.length === 0 || !cases.every((id) => typeof id === 'string' && CASE_ID.test(id))) {
    throw refused(400, `${what} names its batch as "cases", its --cases list, such as "a,b"`);
  }
  return cases;
}

// Starts one batch, `cases`, as an unattended run at `ref`, main when none is
// given: in the queue's worktree brought to that ref, in a new run folder
// under `target`, as a detached process (launch.mjs) that outlives the board.
// The board holds `target` until the run's launch record names it, so that no
// queue starts in between.
function startBatch(target, body) {
  const cases = casesOf(body, 'a start');
  const ref = body.ref === undefined || body.ref === '' ? 'main' : body.ref;
  if (typeof ref !== 'string' || !REF_NAME.test(ref)) throw refused(400, `"ref" names a branch or tag of origin, not ${JSON.stringify(body.ref)}`);
  readyToStart(target, 'auto');
  const { release } = holdTarget(target, { again: BOARD_AGAIN });
  try {
    const commit = fetchRef(ref);
    const worktree = queueWorktree(target, commit);
    const casesDir = join(worktree, relative(kitRoot, join(skillDir, 'cases')));
    const missing = cases.filter((id) => !existsSync(caseFileOf(casesDir, id)));
    if (missing.length > 0) throw new Refused(`no case ${missing.join(', ')} at ${ref} (${commit}), so no run started`);
    const folder = newRunFolder(target, { cases });
    const args = ['--source', resolve(process.env.UAT_SOURCE), '--cases', cases.join(',')];
    launchDetached({ script: worktreeScript(worktree), cwd: worktree, folder, args, how: { by: 'board', ref, commit } });
    return { status: 'started', run: basename(folder), folder, log: join(folder, LOG_FILE), cases, ref, commit };
  } finally {
    release();
  }
}

// How long the board waits for the queue it started to hold UAT_TARGET, in
// milliseconds counted by its checks, one every HANDOVER_POLL, so that a
// fixed clock does not make the wait endless.
const HANDOVER_WAIT = 60_000;
const HANDOVER_POLL = 50;

// Starts the UAT queue with no cut-off, as a detached process of this
// checkout's run.mjs whose output goes to queue.log in `target`, once nothing
// is under way and no unreviewed run exists. The board holds `target` for it
// and hands the queue its hold, and answers that the queue started once the
// queue holds `target` itself. When the queue ends before that, or does not
// take the hold over in time, the board lets its own hold go and says so.
async function startQueue(target) {
  readyToStart(target, 'queue');
  const hold = holdTarget(target, { again: BOARD_AGAIN });
  const log = join(target, QUEUE_LOG);
  let child;
  try {
    refuseUnreviewed(target, fetchMain());
    // One left from before would stop this queue as soon as it holds UAT_TARGET.
    rmSync(join(target, STOP_FILE), { force: true });
    const out = openSync(log, 'a');
    try {
      const env = { ...process.env, [HANDED_HOLD]: JSON.stringify(hold.record) };
      child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'queue'], { cwd: kitRoot, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
    } finally {
      closeSync(out);
    }
  } catch (error) {
    hold.release();
    throw error;
  }
  child.unref();
  let ended = false;
  child.once('exit', () => (ended = true));
  child.once('error', () => (ended = true));
  for (let waited = 0; hold.holds() && !ended && waited < HANDOVER_WAIT; waited += HANDOVER_POLL) await sleep(HANDOVER_POLL);
  // Let go only while the hold is still the board's: once the queue took it
  // over, the queue started, however soon it ended.
  if (hold.holds() && hold.release()) {
    if (ended) throw new Refused(`the queue ended before it held UAT_TARGET, so it did not start: its log, ${log}, says why`);
    try {
      process.kill(child.pid);
    } catch {
      // Ended meanwhile.
    }
    throw new Refused(`the queue did not hold UAT_TARGET within ${HANDOVER_WAIT / 1000} seconds, so the board stopped it: its log, ${log}, says why`);
  }
  const held = queueHold(target);
  return { status: 'started', pid: child.pid, startedAt: held?.pid === child.pid ? held.startedAt : hold.record.startedAt, log };
}

// Asks the queue under way in `target` to stop after the current case, with
// the stop request it reads before each case.
function requestStop(target) {
  if (!target || !queueHold(target)) throw new Refused('no UAT queue is under way, so there is nothing to stop: a batch started on its own runs to its end');
  writeJson(join(target, STOP_FILE), { at: new Date(now()).toISOString() });
  return { status: 'stop-requested', message: 'the queue starts no new case: the case under way finishes, and its run is left under way, for the next queue to resume' };
}

// The batches and the assisted runs of `state`, each with passedOver: why the
// UAT queue passes it over, as it does (passOver), with the run folders in
// `target`, or null when the queue runs it. For a batch whose last run did
// not pass, that run: its date, its issue, the cases that did not pass, and
// the name of its run folder, or null when it is not in `target`. A retry
// from the board, by the batch's --cases list, makes it eligible again.
// `state` is the board's, from the ledger this checkout holds, which the
// queue reads at origin/main: once a review merges, the board agrees with
// the queue when this checkout has pulled main.
function markPassedOver(target, state) {
  const passedOver = new Map(passOver(target, state, () => 'retry it with Retry this batch').map(({ paste, reason, why, lastRun }) => {
    if (!lastRun) return [paste, { reason, why }];
    const { folder, ...run } = lastRun;
    return [paste, { reason, why, lastRun: { ...run, run: folder === null ? null : basename(folder) } }];
  }));
  const marked = (run) => ({ ...run, passedOver: passedOver.get(run.paste) ?? null });
  return { batches: state.batches.map(marked), assisted: state.assisted.map(marked) };
}

// Retries the batch `cases`, its --cases list, which the UAT queue passes
// over as its last run did not pass: records the retry in that run's folder
// in `target`, as `retry` does, so the next queue runs the batch again. It
// writes nothing to the repo.
function retryBatch(target, state, body) {
  const paste = `--cases ${casesOf(body, 'a retry').join(',')}`;
  const named = (run) => run.paste === paste;
  if (state.assisted.some(named)) throw new Refused(`${paste} is assisted: the queue never runs it, so a retry cannot make it eligible. Conduct it through /uat`);
  const batch = state.batches.find(named);
  if (!batch) throw new Refused(`no due batch is ${paste}, so there is nothing to retry`);
  if (!batch.failedRun) throw new Refused(`the queue does not pass over ${paste}: it runs it, as no run of it that did not pass waits for a retry`);
  const lastRun = unretriedFailure(target, batch);
  if (!lastRun) throw new Refused(`the last run of ${paste}, on ${batch.failedRun.date}, is retried already: the next queue runs it`);
  if (!lastRun.folder) throw new Refused(`${noRunFolder(target)}, so there is nowhere to record a retry of ${paste}: change one of its cases to run it again`);
  const retried = retryRun(lastRun.folder);
  return { ...retried, run: basename(lastRun.folder), folder: lastRun.folder };
}

// The log of the run `run`, a run folder directly in `target`, or with
// `queue`, that of the queue the board started, from the byte `from`, as
// readLog reads it, so that the page follows the log as it grows.
function runLog(target, { run, queue, from = '0' }) {
  if (!/^\d+$/.test(from)) throw refused(400, `"from" is the byte a read starts from, not ${from}`);
  if (queue !== undefined) {
    const file = target ? join(target, QUEUE_LOG) : null;
    if (file === null || !existsSync(file)) throw refused(404, 'no queue the board started has a log in UAT_TARGET');
    return { queue: true, ...readLog(file, Number(from)) };
  }
  const folder = target && typeof run === 'string' ? runFolders(target).find((each) => basename(each) === run) : undefined;
  const file = folder === undefined ? null : join(folder, LOG_FILE);
  if (file === null || !existsSync(file)) throw refused(404, `no run ${run} with a log in UAT_TARGET`);
  return { run, ...readLog(file, Number(from)) };
}

const GH_ISSUE_LIST = 'gh issue list --state open --limit 1000 --json number,title,body';
const ISSUES_REUSED_FOR_MS = 60_000;

// The open issues of the repo `repoDir` is a clone of, as `status --issues`
// reads them, listed by gh at most once a minute: `lookUp` returns { issues },
// or { issues: null, error } when gh cannot list them, and `cached` the issues
// gh listed last, or null, without running gh. It only ever reads the tracker.
function openIssues(repoDir) {
  let last = null;
  const cached = () => last?.found.issues ?? null;
  const lookUp = () => {
    if (last && now() - last.at < ISSUES_REUSED_FOR_MS) return last.found;
    // A fixed command line, through the shell so a gh.cmd on PATH runs too.
    const result = spawnSync(GH_ISSUE_LIST, { cwd: repoDir, shell: true, encoding: 'utf8', windowsHide: true });
    let found;
    try {
      if (result.status !== 0) throw new Error((result.stderr || result.stdout || `${GH_ISSUE_LIST} exited ${result.status}`).trim());
      found = { issues: JSON.parse(result.stdout) };
    } catch (error) {
      found = { issues: null, error: `${GH_ISSUE_LIST} failed: ${error.message}` };
    }
    last = { at: now(), found };
    return found;
  };
  return { lookUp, cached };
}

// The Markdown of `status`, from the state of UAT and its commit: the progress
// against the release gate, each batch and assisted run in run order, and the
// passes.
function statusMarkdown(state) {
  const tracking = (run) => {
    if (run.tracking === null) return '- Tracking issue: not looked up, as no `--issues` file was given.';
    return run.tracking.length === 0
      ? `- Tracking issue: none. No open "UAT batch" issue names a \`--cases\` list that starts with \`${run.cases[0]}\`.`
      : `- Tracking issue: ${run.tracking.map((number) => `#${number}`).join(', ')}`;
  };
  // A ledger entry's run, as the day it ran and the issue that reports it.
  const ledgerRunText = (run) => `${run.date.slice(0, 10)}${run.issue === undefined ? '' : `, #${run.issue}`}`;
  const dueReason = (entry) => (entry.lastRun ? `${entry.reason}, last run ${ledgerRunText(entry.lastRun)}` : entry.reason);
  const runsTooLine = (run) =>
    run.runsToo.length === 0 ? [] : [`- Runs too, for the restore points the due cases start from: ${run.runsToo.map((id) => `\`${id}\``).join(', ')}`];
  // One run: a batch, or the assisted cases due cases start from, which only
  // differ in the lines below the tracking issue and their reasons.
  const runSection = (run, index, { extra = [], reason }) => [
    `### ${index + 1}. From \`${run.cases[0]}\`, ${plural(run.cases.length, 'case')}`,
    '',
    tracking(run),
    ...extra,
    '- Due:',
    ...run.due.map((entry) => `  - \`${entry.case}\`: ${reason(entry)}`),
    ...runsTooLine(run),
    '',
    '```text',
    run.line,
    '```',
  ].join('\n');
  const batchSection = (batch, index) => {
    const token = batch.needsToken
      ? '- `UAT_GH_TOKEN`: needed, since a case runs `gh` or reaches GitHub.'
      : '- `UAT_GH_TOKEN`: not needed.';
    return runSection(batch, index, { extra: [token], reason: dueReason });
  };
  const assistedSection = (group, index) => runSection(group, index, { reason: (entry) => `${dueReason(entry)}. Assisted: ${entry.assisted}` });

  const { release, due: dueCases, batches, assisted, passed } = state;
  const progress = release
    ? `UAT cases have passed since the latest release tag, \`${release.name}\`.`
    : 'UAT cases have a Pass in the UAT ledger for what they hold now, and there is no `vX.Y.Z` release tag yet.';
  const gate = state.gate === 'clear'
    ? 'The release gate is **clear**: no case is due.'
    : `The release gate is **closed**: ${plural(dueCases.length, 'case')} ${dueCases.length === 1 ? 'is' : 'are'} due.`;
  const passLine = (entry) => `- \`${entry.case}\`: Pass on ${ledgerRunText(entry)}`;
  const sections = [
    '# UAT status',
    `**${passed.length} of ${state.cases}** ${progress} ${gate}`,
    '## UAT batches',
    batches.length === 0
      ? 'No batch is due.'
      : `${plural(batches.length, 'batch', 'batches')}, in run order. Each runs in a run folder of its own, unattended with \`auto\` or with \`/uat\`.`,
    ...batches.map(batchSection),
    '## Assisted UAT cases',
    assisted.length === 0
      ? 'No assisted case is due.'
      : `${plural(assisted.length, 'run')}, in run order, grouped as batches are. Each runs only with a person, through \`/uat\`, in a run folder of its own.`,
    ...assisted.map(assistedSection),
    '## Passed',
    ['<details>', `<summary>${plural(passed.length, 'case')} passed</summary>`, '', ...passed.map(passLine), '', '</details>'].join('\n'),
    `Built from commit ${state.commit}.`,
  ];
  return `${sections.join('\n\n')}\n`;
}

// The case's chain back to the case that starts from a ref: itself first.
function chainOf(byId, uatCase) {
  const chain = [uatCase];
  for (let next = byId.get(startsFrom(uatCase)); next && !chain.includes(next); next = byId.get(startsFrom(next))) chain.push(next);
  return chain;
}

// A case starts from at most one case, so the cases joined by from.case and
// continues form trees, and a batch is the part of one tree that its due cases
// need: each due case and every case on its chain, in `order`, with the
// `--cases` list that starts its run.
function batchesOf(chains, dueCases) {
  const trees = new Map();
  for (const uatCase of dueCases) {
    const chain = chains.get(uatCase.id);
    const root = chain.at(-1).id;
    if (!trees.has(root)) trees.set(root, new Set());
    for (const member of chain) trees.get(root).add(member);
  }
  const dueIds = new Set(dueCases.map((uatCase) => uatCase.id));
  return [...trees.values()].map((members) => {
    const ids = [...members].sort((a, b) => a.order - b.order).map((member) => member.id);
    return { cases: ids, due: ids.filter((id) => dueIds.has(id)), paste: `--cases ${ids.join(',')}` };
  });
}

// Deletes what a finished run no longer needs and keeps its record. Each log
// folder's name is built from a working copy under this run folder, so no other
// project's logs can match. It can run again after a failure. First it stops
// every process whose command line or executable lies under the run folder
// (processes.mjs), such as a server a case session left running, which would
// otherwise keep a working copy from being deleted, and prints each one it
// stopped. A process that only has its current directory there cannot be
// found by its command line, so a delete that still fails says so.
function clean(options) {
  const runDir = resolve(options.run);
  const state = loadState(runDir);
  const pending = state.cases.filter((id) => !state.results[id]);
  if (pending.length > 0) throw new Refused(`cases without a result: ${pending.join(', ')}`);
  const { steps, store, points } = paths(runDir);
  const logs = state.cases.map((id) => logFolder(join(realpathSync(runDir), 'steps', id, 'repo')));
  // What auto's liveness check left: its folder, and the session log of its working copy.
  const liveness = join(runDir, 'liveness');
  const livenessLogs = logFolder(join(realpathSync(runDir), 'liveness', 'repo'));
  const stopped = stopProcessesUnder(runDir);
  const failed = deleteAll([...logs, livenessLogs, liveness, steps, store, points]);
  if (failed.length > 0) {
    const first = stopped.length === 0 ? '' : ` It stopped first: ${stopped.map((entry) => `${entry.pid} (${entry.commandLine ?? entry.executable})`).join(', ')}.`;
    throw new Refused(
      `could not delete: ${failed.join(', ')}. A process may still have it open as its current directory, which clean cannot find by its command line: close it, as a case session still open, and run clean again.${first}`,
    );
  }
  print({ status: 'cleaned', run: runDir, stopped });
}

// A retry of a finished run that did not pass, recorded in its run folder,
// outside the repo as the run folder is: the UAT queue passes over a batch
// whose last run did not pass until that run is retried, or until the
// fingerprint of one of the cases it ran changes. It applies to that run
// alone, so a retry whose run fails again needs a retry of its own.
const RETRY_FILE = 'retry.json';
const retry = (options) => print(retryRun(resolve(options.run)));

// Records the retry of the run in `runDir`, and returns what retry prints.
function retryRun(runDir) {
  const state = loadState(runDir);
  if (!existsSync(paths(runDir).summary)) {
    throw new Refused(`the run in ${runDir} has not finished, as its report has not run: the queue resumes it, so it needs no retry`);
  }
  const notPassed = state.cases.filter((id) => state.results[id] && state.results[id].verdict !== 'Pass' && state.results[id].verdict !== SKIPPED);
  if (notPassed.length === 0) throw new Refused(`every case the run in ${runDir} ran passed: there is nothing to retry`);
  writeJson(join(runDir, RETRY_FILE), { at: new Date(now()).toISOString() });
  return { status: 'retried', run: runDir, cases: notPassed };
}

// What the UAT queue keeps under UAT_TARGET: its worktree, on its branch, its
// hold on UAT_TARGET, and in each run folder it starts, the record of how that
// run was started and its log (launch.mjs). A queue the board starts logs its
// own output beside them.
const WORKTREE = 'worktree';
const QUEUE_BRANCH = 'uat/queue';
const QUEUE_FILE = 'queue.json';
const QUEUE_LOG = 'queue.log';
// The stop request: while it exists in UAT_TARGET, the queue under way starts
// no new case. The board writes it.
const STOP_FILE = 'stop-request.json';

// The commit of origin/main, fetched into this checkout's repo.
function fetchMain() {
  git(kitRoot, ['fetch', '-q', 'origin', 'main']);
  return git(kitRoot, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
}

// The queue's worktree of this checkout's repo under `target`, created on
// first use, brought to `commit` on the queue's branch. The queue never runs
// from the checkout it was called from, so it never tests the branch or the
// uncommitted change the person has there. Its branch is reset to `commit`,
// which a board start can make a ref other than main, and so it is refused
// while the branch holds a commit origin does not. An uncommitted change in it, such as the drift a run cut
// short recorded, is carried over, and git refuses to bring it there over one
// it would overwrite, so nothing in it is discarded.
function queueWorktree(target, commit) {
  const worktree = join(target, WORKTREE);
  if (!existsSync(worktree)) {
    // A worktree folder deleted by hand leaves its registration behind.
    git(kitRoot, ['worktree', 'prune']);
    git(kitRoot, ['worktree', 'add', '-q', '--no-track', '-B', QUEUE_BRANCH, worktree, commit]);
    return worktree;
  }
  if (!isQueueWorktree(worktree)) throw new Refused(`${worktree} is not the queue's worktree of ${kitRoot}: move it out of ${target}, and the queue creates its worktree there`);
  // A commit on the branch that origin does not hold, such as a review not
  // pushed yet, would drop off it.
  const unpushed = git(worktree, ['rev-list', '--max-count=1', QUEUE_BRANCH, '--not', '--remotes=origin', '--tags']);
  if (unpushed !== '') {
    throw new Refused(`the queue's branch ${QUEUE_BRANCH} in ${worktree} holds commit ${unpushed}, which origin does not hold, and bringing the worktree to ${commit} would drop it: push it, or put it on a branch of its own, then start again`);
  }
  git(worktree, ['checkout', '-q', '--no-track', '-B', QUEUE_BRANCH, commit]);
  return worktree;
}

// Whether `worktree` is a worktree of this checkout's repo, at its top. git in
// a folder that is no worktree acts on the repo around it, which may be the
// person's own checkout.
function isQueueWorktree(worktree) {
  const resolved = (dir, args) => {
    const found = tryGit(dir, ['rev-parse', '--path-format=absolute', ...args]);
    return found === null ? null : realpathSync.native(found);
  };
  return resolved(worktree, ['--show-toplevel']) === realpathSync.native(worktree)
    && resolved(worktree, ['--git-common-dir']) === resolved(kitRoot, ['--git-common-dir']);
}

// The UAT ledger at `commit` of this checkout's repo, empty when it has none.
function ledgerAt(commit) {
  const path = relative(kitRoot, ledgerFile(join(skillDir, 'cases'))).replaceAll('\\', '/');
  const text = tryGit(kitRoot, ['show', `${commit}:${path}`]);
  return text === null ? {} : JSON.parse(text);
}

// Each launched run among the run folders in `target` whose process is alive,
// with its launch record: an unattended run the queue started that is under
// way. A run whose process died, as a crash leaves it, is not under way, so it
// never blocks a later run. (A run started by hand with `auto` keeps no launch
// record, so it is not listed; runsUnderWay, which the board shows, lists
// every run with a case left, live or not.) A run that ended normally records
// when, so a pid the system gives another process later does not count.
function launchedRunsAlive(target) {
  return runFolders(target).flatMap((folder) => {
    const launched = readJsonOrNull(join(folder, LAUNCH_FILE));
    return launched && launched.endedAt === undefined && alive(launched.pid) ? [{ folder, ...launched }] : [];
  });
}

// Holds `target` for this queue, from its first git command to its last run,
// so that a second queue never starts between two runs or before the first:
// queue.json there names the queue's process, and counts only while it is
// alive (hold.mjs). The board holds it too, while it starts a run, and hands
// its hold to the queue it starts, as `handed`, which the queue takes over
// while it still names the board, so that no run starts before the queue
// holds UAT_TARGET itself. `again` says what to do once the holder ends.
// Returns the hold: its `record`, `holds()` and `release()`.
//
// A write of the hold that Windows still refuses once it is tried again, as
// it does while another process has queue.json open (#303), is a refusal like
// the others, not a crash: takeHold leaves no claim and no draft behind.
function holdTarget(target, { again = 'run queue again once it ends', handed = null } = {}) {
  const file = join(target, QUEUE_FILE);
  let hold;
  try {
    hold = takeHold(file, { now, handed });
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
    throw new Refused(`the write of the hold on ${target}, ${file}, was refused (${error.code}), as Windows refuses one while another process has that file open: ${again}`);
  }
  if (hold.held) return hold;
  if (hold.holder) throw new Refused(`another UAT queue is under way in ${target} (process ${hold.holder.pid}, started at ${hold.holder.startedAt}): ${again}`);
  throw new Refused(`another UAT queue started in ${target} at the same moment: ${again}`);
}

// The environment variable that hands the board's hold to the queue it
// starts: the hold's record, as JSON.
const HANDED_HOLD = 'UAT_HANDED_HOLD';

// The hold the board handed to this queue when it started it, or null. It is
// taken out of the environment, so that no run the queue starts inherits it.
function handedHold() {
  const text = process.env[HANDED_HOLD];
  delete process.env[HANDED_HOLD];
  try {
    const { pid, startedAt } = JSON.parse(text);
    return Number.isInteger(pid) && typeof startedAt === 'string' ? { pid, startedAt } : null;
  } catch {
    return null;
  }
}

// What a refusal tells the person who started a run from the board.
const BOARD_AGAIN = 'start it from the board again once it ends';

// Each unreviewed run among the run folders in `target`, as its folder and
// the cases whose ledger entries `ledger`, the one on main, lacks: a run whose
// report has run, so its summary.md exists, and whose change to the ledger is
// not on main. That change is an entry for each case with a result other than
// a skip, and it is on main when main's entry for the case is dated on or
// after the run: its own entry, or one a later run left.
function unreviewedRuns(target, ledger) {
  return runFolders(target).flatMap((folder) => {
    const { state: stateFile, summary } = paths(folder);
    const state = readJsonOrNull(stateFile);
    if (!existsSync(summary) || !Array.isArray(state?.cases) || !state.results) return [];
    const onMain = (id) => ledger[id] !== undefined && Date.parse(ledger[id].date) >= Date.parse(state.createdAt);
    const missing = state.cases.filter((id) => state.results[id] && state.results[id].verdict !== SKIPPED && !onMain(id));
    return missing.length === 0 ? [] : [{ folder, cases: missing }];
  });
}

// The queue's refusal while an unreviewed run exists in `target`, against the
// ledger at `commit`, origin/main: it names each one.
function refuseUnreviewed(target, commit) {
  const unreviewed = unreviewedRuns(target, ledgerAt(commit));
  if (unreviewed.length === 0) return;
  const named = unreviewed.map(({ folder, cases }) => `${folder} (${cases.join(', ')})`).join('; ');
  throw new Refused(`an unreviewed run exists, whose ledger change is not on origin/main: ${named}. Review it and merge its ledger change into main, or move its run folder out of ${target} if it is not to be reviewed, then run queue again: the queue never reruns a case whose pass only awaits a merge`);
}

// The morning review of the unreviewed runs in `target`, as the board serves
// it: `main`, the commit of origin/main they are unreviewed against, and in
// `runs` each unreviewed run that closes on the board, as closesHere tells
// them, in the review's order (review.mjs): newest first, with who started it
// and at what ref as its launch record names them (null for a run started by
// hand), its case ids in run order, and its `entries`, its cases in the
// review's order. Each case holds what review.md holds, its run's ref, and how
// many drift answers its run added and how many times it was reset. Every
// other unreviewed run, which ran its cases outside the queue's worktree and
// is closed where it ran, is in `elsewhere`, in the same shape and order, and
// is no part of the review. `fetched` says whether origin was fetched for it:
// when the fetch fails, the review is read against the origin/main this
// checkout fetched last, and `fetchError` says why. With no UAT_TARGET, or no
// run in it whose report has run, the review is empty, and origin is not
// fetched.
async function reviewUnreviewed(target) {
  if (reportedRuns(target).length === 0) return { main: null, fetched: false, runs: [], elsewhere: [] };
  const fetchError = await fetchMainInBackground();
  const main = tryGit(kitRoot, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}']);
  if (main === null) throw new Refused(`${fetchError ?? 'origin/main is not there'}, and this checkout holds no origin/main fetched before, so the review cannot tell which runs are unreviewed`);
  const runs = unreviewedRuns(target, ledgerAt(main)).map(({ folder }) => reviewRun(folder)).filter((run) => run !== null);
  const queueCases = queueCasesDir(target);
  const shown = (each) => morningReview(each).map(({ run, folder, createdAt, by, ref, cases, entries }) => ({ run, folder, createdAt, by, ref, cases, entries }));
  return {
    main,
    fetched: fetchError === null,
    ...(fetchError === null ? {} : { fetchError }),
    runs: shown(runs.filter((run) => closesHere(run.casesDir, queueCases))),
    elsewhere: shown(runs.filter((run) => !closesHere(run.casesDir, queueCases))),
  };
}

// The folder of the cases in the queue's worktree in `target`, or null when
// `target` holds no queue's worktree.
function queueCasesDir(target) {
  const worktree = join(target, WORKTREE);
  if (!existsSync(worktree) || !isQueueWorktree(worktree)) return null;
  return join(worktree, relative(kitRoot, join(skillDir, 'cases')));
}

// Whether a run that ran the cases in `casesDir` closes on the board: it ran
// them in the queue's worktree, whose cases are in `queueCases`, so its ledger
// change and its drift are there. A run that ran its cases elsewhere, as one
// conducted from another checkout does, wrote them there, and is closed there.
function closesHere(casesDir, queueCases) {
  return queueCases !== null && typeof casesDir === 'string' && existsSync(casesDir) && existsSync(queueCases)
    && realpathSync.native(casesDir) === realpathSync.native(queueCases);
}

// The name of each run folder in `target` whose report has run, so that it
// holds summary.md, in name order: none with no UAT_TARGET.
const reportedRuns = (target) => (target ? runFolders(target).filter((folder) => existsSync(paths(folder).summary)).map((folder) => basename(folder)).sort() : []);

// The longest the review waits for origin, before it reads the origin/main
// fetched last instead.
const REVIEW_FETCH_MS = 30_000;

// Fetches origin's main into this checkout's repo as a process the board does
// not wait on, so that it answers every other request meanwhile, with no
// prompt for credentials, which nobody would answer: resolves with null, or
// with why the fetch failed or took longer than REVIEW_FETCH_MS.
function fetchMainInBackground() {
  return new Promise((resolve) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    const child = spawn('git', ['-C', kitRoot, 'fetch', '-q', 'origin', 'main'], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: REVIEW_FETCH_MS });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => resolve(`git fetch origin main failed: ${error.message}`));
    child.on('close', (code, signal) => {
      if (code === 0) resolve(null);
      else resolve(`git fetch origin main failed: ${signal ? `no answer from origin in ${REVIEW_FETCH_MS / 1000} seconds` : stderr.trim() || `exit ${code}`}`);
    });
  });
}

// The run in `folder` as the review gathers it, its cases in run order with
// what review.md holds of each and `leftRunning`, the processes the UAT
// driver stopped once its step was graded, as its step folder records them,
// none once the run is cleaned; or null when its state cannot be read, as a
// run written over since unreviewedRuns read it may leave it.
function reviewRun(folder) {
  const state = readJsonOrNull(paths(folder).state);
  if (!Array.isArray(state?.cases) || !state.results) return null;
  const launched = readJsonOrNull(join(folder, LAUNCH_FILE));
  const run = basename(folder);
  const ref = launched?.ref ?? null;
  const cases = state.cases.map((id) => {
    const outcome = state.results[id];
    const result = readJsonOrNull(paths(folder).result(id));
    const leftRunning = readJsonOrNull(join(paths(folder).step(id), LEFT_RUNNING_FILE));
    return {
      run,
      ref,
      case: id,
      title: readJsonOrNull(caseFileOf(state.casesDir, id))?.title ?? id,
      verdict: outcome?.verdict ?? SKIPPED,
      line: outcome?.line ?? 'The run never reached this case.',
      assertions: result?.assertions ?? [],
      criteria: (result?.judge ?? []).map(({ criterion, result: graded, evidence }) => ({ criterion, result: graded, evidence, cited: cites(evidence) })),
      findings: result?.findings ?? { skill: [], environment: [] },
      drift: state.drift?.[id] ?? 0,
      resets: state.resets?.[id] ?? 0,
      leftRunning: Array.isArray(leftRunning) ? leftRunning : [],
    };
  });
  return { run, folder, createdAt: state.createdAt, by: launched?.by ?? null, ref, casesDir: state.casesDir, cases };
}

// The finished run in `folder` as closing reads it (closing.mjs): its
// verdicts, the cases it recorded a result for, its summary with the paths of
// this machine taken out, since it leaves the machine in its batch's issue,
// its ref, what closing recorded in it and whether it was cleaned.
function closingRun(folder, target) {
  const state = readJson(paths(folder).state);
  const { steps, store, points, summary } = paths(folder);
  return {
    run: basename(folder),
    folder,
    createdAt: state.createdAt,
    cases: state.cases,
    verdicts: Object.fromEntries(state.cases.map((id) => [id, state.results[id]?.verdict ?? SKIPPED])),
    recorded: state.cases.filter((id) => state.results[id] && state.results[id].verdict !== SKIPPED),
    summary: withoutPaths(readFileSync(summary, 'utf8'), target),
    ref: readJsonOrNull(join(folder, LAUNCH_FILE))?.ref ?? null,
    casesDir: state.casesDir,
    closing: readJsonOrNull(join(folder, CLOSING_FILE)),
    cleaned: ![steps, store, points].some((each) => existsSync(each)),
  };
}

// `text` with each path of this machine a grader may have written in it, the
// run folders under `target`, the clone and the home folder, put as
// `<UAT_TARGET>`, `<UAT_SOURCE>` and `~`, with either slash, and on Windows in
// any case.
function withoutPaths(text, target) {
  const named = [[target, '<UAT_TARGET>'], [process.env.UAT_SOURCE && resolve(process.env.UAT_SOURCE), '<UAT_SOURCE>'], [homedir(), '~']];
  let result = text;
  for (const [path, name] of named.filter(([path]) => path)) {
    for (const form of new Set([path, path.replaceAll('\\', '/')])) {
      result = result.replace(new RegExp(escapeRegExp(form), process.platform === 'win32' ? 'gi' : 'g'), name);
    }
  }
  return result;
}

// The run named `name` among the run folders in `target`, once its report has
// run, as closing reads it, with the queue's worktree and its run.mjs, or null:
// what clean takes, whether its review merged or not.
function closedRun(target, name) {
  const folder = target ? runFolders(target).find((each) => basename(each) === name) : undefined;
  if (folder === undefined || !existsSync(paths(folder).summary) || readJsonOrNull(paths(folder).state) === null) return null;
  const worktree = join(target, WORKTREE);
  return { run: closingRun(folder, target), worktree, script: worktreeScript(worktree) };
}

// The name of each run folder in `target` whose review has a pull request and
// that is not cleaned yet, in name order: the runs the board offers to clean.
function closedRuns(target) {
  if (!target) return [];
  return runFolders(target)
    .filter((folder) => readJsonOrNull(join(folder, CLOSING_FILE))?.pr !== undefined)
    .filter((folder) => { const { steps, store, points } = paths(folder); return [steps, store, points].some((each) => existsSync(each)); })
    .map((folder) => basename(folder))
    .sort();
}

// The night whose review the board closes (closing.mjs): every unreviewed run
// in `target`, against the origin/main this checkout fetched last, as the
// review read it, in the order the runs started, as closingRun reads it; and
// the queue's worktree, where each of them ran its cases and so wrote its
// ledger change and drift, with its branch and how to read its git and its
// ledger. A run that ran its cases elsewhere, as one conducted from another
// checkout does, wrote its ledger change there, so it is left out of the night
// and named as `elsewhere`, as closesHere tells them for the review too. `issues` are the open issues gh listed last, or
// null, and `tracking` the ones among them that track a batch, by its first
// case, oldest first, or null when gh listed none. It is refused with no run to review in the worktree.
function closingNight(target, issues) {
  if (!target) throw new Refused('the board closes a review only with UAT_TARGET set, where the unreviewed runs are');
  const main = tryGit(kitRoot, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}']);
  if (main === null) throw new Refused('this checkout holds no origin/main fetched, so no run can be told unreviewed: read the morning review, which fetches it, then close it');
  const folders = unreviewedRuns(target, ledgerAt(main)).map(({ folder }) => folder);
  if (folders.length === 0) throw new Refused(`no unreviewed run in ${target}, against origin/main at ${main}: there is no review to close`);
  const worktree = join(target, WORKTREE);
  const casesDir = queueCasesDir(target);
  if (casesDir === null) throw new Refused(`${worktree} is not the queue's worktree of ${kitRoot}, where the night's review is committed`);
  const runs = runOrder(folders.map((folder) => closingRun(folder, target)));
  const inWorktree = runs.filter((run) => closesHere(run.casesDir, casesDir));
  const elsewhere = runs.filter((run) => !inWorktree.includes(run)).map(({ run, folder }) => ({ run, folder }));
  if (inWorktree.length === 0) {
    throw new Refused(`every unreviewed run in ${target} ran its cases outside the queue's worktree, so none of their ledger changes is in ${worktree}: close each where it ran, with report --issue, a commit and a pull request there`);
  }
  const inRepo = (path) => relative(kitRoot, path).replaceAll('\\', '/');
  return {
    worktree,
    script: worktreeScript(worktree),
    branch: QUEUE_BRANCH,
    main,
    runs: inWorktree,
    elsewhere,
    ledgerPath: inRepo(ledgerFile(join(skillDir, 'cases'))),
    casesPath: inRepo(join(skillDir, 'cases')),
    ledger: () => loadLedger(casesDir),
    tracking: (cases) => (issues ? trackingIssues(issues, cases) : null),
    git: (args, { allowFail = false } = {}) => (allowFail ? (tryGit(worktree, args) ?? '') : git(worktree, args)),
    // A git command's output as it prints it, its leading spaces kept, as
    // the columns of `status --porcelain` need.
    gitRaw: (args) => gitOutput(worktree, args),
  };
}

// The run.mjs of the queue's worktree, which runs each unattended run.
const worktreeScript = (worktree) => join(worktree, relative(kitRoot, fileURLToPath(import.meta.url)));

// What keeps another unattended run from starting in `target`, said in words,
// or null: an unattended run under way, as its launch record names it, or a
// queue that holds `target`, which it does between its runs too.
function inTheWay(target) {
  const [run] = launchedRunsAlive(target);
  if (run) return `another unattended run is under way in ${run.folder}, started by the ${run.by} at ${run.ref} (process ${run.pid})`;
  const held = queueHold(target);
  return held ? `the UAT queue is under way in ${target} (process ${held.pid}, started at ${held.startedAt})` : null;
}

// The hold of another process on `target`, a queue's or the board's while it
// starts a run, or null when there is none or its process is gone.
const queueHold = (target) => holderOf(join(target, QUEUE_FILE));

// The run folder under `target` the next run of `batch` gets, named from the
// local date and the batch's first case, with -2, -3 and so on after a run of
// the same batch that day, so that two runs never share one.
function nextRunFolder(target, batch) {
  const base = `${today()}-${batch.cases[0]}`;
  for (let n = 1; ; n += 1) {
    const folder = join(target, n === 1 ? base : `${base}-${n}`);
    if (!existsSync(folder)) return folder;
  }
}

// A new run folder under `target` for `batch`, as nextRunFolder names it.
function newRunFolder(target, batch) {
  const folder = nextRunFolder(target, batch);
  mkdirSync(folder);
  return folder;
}

// Each run the queue started and cut short among the run folders in `target`,
// oldest first: one whose report has not run, as a cut-off, a stop request,
// the weekly threshold or a crash leaves it. It is not an unreviewed run, and
// the next queue resumes it from its restore point before it starts another
// batch. `gone` lists the cases of the run that no case file in the queue's
// worktree holds any more, which it cannot resume. (The queue refuses to
// start while a launched run is alive, so none of these is.)
function runsCutShort(target) {
  return runFolders(target)
    .flatMap((folder) => {
      const launched = readJsonOrNull(join(folder, LAUNCH_FILE));
      const state = readJsonOrNull(paths(folder).state);
      if (launched?.by !== 'queue' || existsSync(paths(folder).summary) || !Array.isArray(state?.cases) || !state.results) return [];
      const gone = state.cases.filter((id) => !existsSync(caseFileOf(state.casesDir, id)));
      return [{ folder, cases: state.cases, gone, createdAt: state.createdAt }];
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

// The run folder in `target` of the run dated `date`, as the ledger dates its
// entries, or null when it is not there.
function runFolderDated(target, date) {
  return runFolders(target).find((folder) => readJsonOrNull(paths(folder).state)?.createdAt === date) ?? null;
}

// The last run of `batch`, as `status --json` lists it, for which the UAT
// queue passes the batch over: its failedRun, with the run folder in `target`
// dated as that run is, or null when the folder is not there, unless that run
// was retried. Null when the queue does not pass the batch over for its run.
function unretriedFailure(target, batch) {
  const run = batch.failedRun;
  if (!run) return null;
  const folder = target ? runFolderDated(target, run.date) : null;
  if (folder && existsSync(join(folder, RETRY_FILE))) return null;
  return { ...run, folder };
}

// Why the run folder of a batch's last run, as unretriedFailure finds it in
// `target`, is not found.
const noRunFolder = (target) => (target ? `its run folder is not in ${target}` : 'UAT_TARGET is not set, so its run folder cannot be found');

// Each run of `state`, as `status --json` prints it, that the queue passes
// over, with why: a batch whose last run did not pass, unless that run was
// retried, then each assisted run, which only runs with a person. `retryHow`
// says how to retry a run, given its folder in `target`.
function passOver(target, state, retryHow) {
  const failed = state.batches.flatMap((batch) => {
    const lastRun = unretriedFailure(target, batch);
    if (!lastRun) return [];
    const { folder } = lastRun;
    const reported = lastRun.issue === undefined ? '' : `, reported in #${lastRun.issue}`;
    const how = folder ? `${retryHow(folder)}, or change one of its cases` : `${noRunFolder(target)}, so change one of its cases to run it again`;
    const why = `its last run, on ${lastRun.date}${reported}, did not pass (${lastRun.cases.join(', ')}), and none of the cases it ran has changed since: ${how}`;
    return [{ cases: batch.cases, paste: batch.paste, reason: 'failed', lastRun, why }];
  });
  const assisted = state.assisted.map((group) => ({
    cases: group.cases,
    paste: group.paste,
    reason: 'assisted',
    why: `it only runs with a person, through /uat: ${group.due.map((entry) => `${entry.case}, ${entry.assisted}`).join('; ')}`,
  }));
  return [...failed, ...assisted];
}

// The UAT queue: resumes each run it cut short, then runs every due batch, in
// the order `status` gives, one after another as unattended runs, each in a
// run folder of its own under UAT_TARGET, from the queue's worktree at
// origin/main. It passes the quota thresholds on to each run and stops at the
// first run that does not finish. Before each case, in each run, it starts no
// new case once its cut-off has passed or a stop request exists, the file
// stop-request.json in UAT_TARGET, and leaves the run under way to resume.
// It never calls gh, so it never writes to the tracker.
async function queue(options) {
  const thresholds = thresholdsOf(options, 'queue');
  const cutOff = options['cut-off'];
  if (cutOff !== undefined && !CUT_OFF.test(cutOff)) usage(`queue --cut-off takes a time of day as hh:mm, such as 06:00, not ${cutOff}`);
  if (!options.source) usage('queue needs --source <repo>, or the UAT_SOURCE environment variable');
  if (!process.env.UAT_TARGET) usage('queue needs the UAT_TARGET environment variable: its run folders and its worktree go there');
  const target = resolve(process.env.UAT_TARGET);
  mkdirSync(target, { recursive: true });
  const [underWay] = launchedRunsAlive(target);
  if (underWay) {
    throw new Refused(`another unattended run is under way in ${underWay.folder}, started by the ${underWay.by} at ${underWay.ref} (process ${underWay.pid}): two UAT drivers never share the worktree or the quota, so run queue again once it ends`);
  }
  // The hold the board handed to this queue, if it started it: since then the
  // board has offered to stop it.
  const handed = handedHold();
  const offeredSince = handed === null ? NaN : Date.parse(handed.startedAt);
  const { release } = holdTarget(target, { handed });
  // A stop request is for the queue under way, so one left from before stops
  // no new queue, and one that was honoured goes with the queue. One made
  // while the board offered to stop this queue is for it.
  const stopFile = join(target, STOP_FILE);
  const requested = Date.parse(readJsonOrNull(stopFile)?.at);
  if (!(requested >= offeredSince)) rmSync(stopFile, { force: true });
  try {
    return await runQueue(target, options, thresholds, { until: cutOff === undefined ? undefined : cutOffAt(cutOff), stopFile });
  } finally {
    rmSync(stopFile, { force: true });
    release();
  }
}

// The queue once it holds `target`: the unreviewed-run refusal, the worktree,
// the resume of each run it cut short and each due batch's run, until `stopAt`, the
// cut-off and the stop request, stops it.
async function runQueue(target, options, thresholds, stopAt) {
  const commit = fetchMain();
  refuseUnreviewed(target, commit);
  const worktree = queueWorktree(target, commit);
  const script = worktreeScript(worktree);
  const args = [
    '--max-five-hour', String(thresholds.five_hour),
    '--max-weekly', String(thresholds.seven_day),
    '--stop-file', stopAt.stopFile,
    ...(stopAt.until === undefined ? [] : ['--until', new Date(stopAt.until).toISOString()]),
  ];
  const runs = [];
  const passedOver = [];
  const outcome = (status, extra = {}) => ({ status, worktree, branch: QUEUE_BRANCH, commit, runs, passedOver, ...extra });
  // What the queue prints when it is to start no new case, or null.
  const stopped = () => {
    const reason = stopReason(stopAt);
    if (reason === null) return null;
    const left = runsCutShort(target).filter((run) => run.gone.length === 0).map((run) => run.folder);
    const resumes = left.length === 0 ? '' : `: ${plural(left.length, 'run is', 'runs are')} left under way, ${left.join(', ')}, and the next queue resumes ${left.length === 1 ? 'it' : 'them'} first`;
    return outcome(reason, { message: `${STOP_REASONS[reason]}, so the queue starts no new case${resumes}` });
  };
  // Runs `auto` in `folder`, and returns what the queue prints when the run
  // did not finish, or null.
  const launch = async ({ folder, cases, extra, resumed }) => {
    const log = join(folder, LOG_FILE);
    process.stderr.write(`queue: ${resumed ? 'resumes' : 'runs'} --cases ${cases.join(',')} in ${folder}\n`);
    const exit = await launchAuto({ script, cwd: worktree, folder, args: [...args, ...extra], how: { by: 'queue', ref: 'main', commit } });
    runs.push({ folder, cases, log, exit, resumed });
    if (exit === 0 && existsSync(paths(folder).summary)) return null;
    if (exit === 0) return stopped() ?? outcome('stopped', { message: `the run in ${folder} stopped under way, and its log, ${log}, says why: the next queue resumes it` });
    process.exitCode = EXIT_REFUSED;
    const message = `the run in ${folder} did not finish (auto exited ${exit}), so the queue stops before the next batch: its log, ${log}, says why. Once that is fixed, run queue again, which resumes it first`;
    return outcome('stopped', { message });
  };

  for (const { folder, cases, gone } of runsCutShort(target)) {
    if (gone.length > 0) {
      // Its cases come due again, and run in a run folder of their own.
      const why = `the run in ${folder}, cut short, holds ${gone.join(', ')}, which no case file on main holds any more, so it cannot resume: move its run folder out of ${target}`;
      passedOver.push({ cases, paste: `--cases ${cases.join(',')}`, reason: 'cases-gone', folder, why });
      continue;
    }
    const ended = stopped() ?? (await launch({ folder, cases, extra: [], resumed: true }));
    if (ended) return print(ended);
  }
  const listed = spawnSync(process.execPath, [script, 'status', '--json'], { cwd: worktree, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) {
    throw new Refused(`status failed in the queue's worktree ${worktree}, so no batch ran: ${(listed.stdout || listed.stderr).trim()}. Fix what it names on main, then run queue again`);
  }
  const state = JSON.parse(listed.stdout);
  const batchesPassedOver = passOver(target, state, (folder) => `retry it with \`node ${script} retry --run ${folder}\``);
  passedOver.push(...batchesPassedOver);
  for (const entry of passedOver) process.stderr.write(`queue: passes over ${entry.paste}: ${entry.why}\n`);
  const skipped = new Set(batchesPassedOver.map((entry) => entry.paste));
  for (const batch of state.batches.filter((each) => !skipped.has(each.paste))) {
    let ended = stopped();
    if (ended === null) {
      const folder = newRunFolder(target, batch);
      ended = await launch({ folder, cases: batch.cases, extra: ['--source', resolve(options.source), '--cases', batch.cases.join(',')], resumed: false });
    }
    if (ended) return print(ended);
  }
  print(outcome('done'));
}

// The local date as yyyymmdd, the name of a run folder made under UAT_TARGET.
function today() {
  const day = new Date(now());
  return `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
}

// Each command and its usage line, the only place that says which options it
// takes: parseArgs refuses any option its line does not name, and the usage
// message shows the lines.
const COMMANDS = {
  init: { action: init, usage: '--run <dir> --source <repo> [--cases a,b] [--cases-dir <dir>]' },
  next: { action: next, usage: '--run <dir>' },
  check: { action: check, usage: '--run <dir> [--turn <n>]' },
  record: { action: record, usage: '--run <dir> --grades <file> [--keep-point yes]' },
  skip: { action: skip, usage: '--run <dir> --reason <text>' },
  reset: { action: reset, usage: '--run <dir> --case <id>' },
  drift: { action: drift, usage: '--run <dir> --when <question> --intent <answer> --reason <why>' },
  report: { action: report, usage: '--run <dir> [--issue <n>]' },
  clean: { action: clean, usage: '--run <dir>' },
  retry: { action: retry, usage: '--run <dir>' },
  regrade: {
    action: (options) => {
      if (!options.case) usage('regrade needs --case <id>');
      print(regrade(options));
    },
    usage: '--run <dir> --case <id> [--cases-dir <dir>] [--judge-model <m>]',
  },
  due: { action: due, usage: '[--cases-dir <dir>] [--release]' },
  status: { action: status, usage: '[--cases-dir <dir>] [--issues <file>] [--json]' },
  auto: { action: async (options) => print(await auto(options)), usage: '--run <dir> [--source <repo>] [--cases a,b] [--cases-dir <dir>] [--judge-model <m>] [--max-five-hour <pct>] [--max-weekly <pct>] [--until <time>] [--stop-file <file>]' },
  board: { action: board, usage: '[--cases-dir <dir>] [--port <n>]' },
  queue: { action: queue, usage: '[--source <repo>] [--max-five-hour <pct>] [--max-weekly <pct>] [--cut-off <hh:mm>]' },
};
// The commands that read no run folder of their own.
const NO_RUN = ['due', 'status', 'board', 'queue'];
// The commands that read each UAT variable missing from their environment
// from the Windows user environment (user-environment.mjs), and pass it on to
// every run they start.
const READS_USER_ENVIRONMENT = ['board', 'queue', 'auto'];
const usageLine = (command) => `node run.mjs ${command} ${COMMANDS[command].usage}`;
const optionsOf = (command) => [...COMMANDS[command].usage.matchAll(/--([a-z-]+)/g)].map(([, name]) => name);

const [command, ...rest] = process.argv.slice(2);
if (!Object.hasOwn(COMMANDS, command ?? '')) usage(`usage:\n${Object.keys(COMMANDS).map((name) => `  ${usageLine(name)}`).join('\n')}`);
try {
  const options = parseArgs(command, rest);
  if (READS_USER_ENVIRONMENT.includes(command)) fillFromUserEnvironment();
  const startsRuns = command === 'init' || command === 'auto';
  if (startsRuns && !options.run && process.env.UAT_TARGET) options.run = join(process.env.UAT_TARGET, today());
  if (!options.run && !NO_RUN.includes(command)) usage(startsRuns ? '--run <dir> is required, or the UAT_TARGET environment variable' : '--run <dir> is required');
  options.source ??= process.env.UAT_SOURCE;
  await COMMANDS[command].action(options);
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  print({ status: 'refused', message: error.message });
  process.exit(EXIT_REFUSED);
}
