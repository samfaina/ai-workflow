// The UAT driver: `run.mjs auto` conducts an unattended run of one UAT batch,
// playing the person of an assisted run. For each case it runs run.mjs's own
// commands (next, check, record, skip, reset, report) and reader.mjs's, so both
// flows keep the same state, refusals and files:
//
//   next → shell lines → case session in `claude -p` → follow-up turns →
//   check → grading → record → stop what the step left running → cleanup
//   lines, until next is done, then report.
//
// A case session runs in the working copy with the kit loaded from this
// checkout, and its permission prompts go to the permission host
// (permission-host.mjs). Every turn after the first, and every case that
// `continues` an earlier one, resumes the session by id with the same flags.
// Its --settings give it a PreToolUse hook on AskUserQuestion (ask-hook.mjs),
// which answers each question with options by ANSWERING.md, records a drift
// answer, or ends the step at a stop point. A turn that ends in prose gets one
// judgement call by ANSWERING.md, unless no `turns` or `answers` entry is
// left: it answers each question of the turn, from an entry or by taking the
// agent's recommendation as a recorded drift answer, and the replies sent are
// logged for grading. A drift answer names the closest entry it ruled out, and
// an end at a stop point names the check that expects it. How the step ended
// is saved in the step folder. Each step gets one judgement call by
// GRADING.md, and grades it refuses twice are recorded as Not proven so that
// the run goes on, as GRADING.md says. Before the first case, a liveness
// check confirms that the hook and the permission host are live.
//
// A case writes to GitHub only on the scratch repo, the source clone's GitHub
// remote: the permission host filters the session's gh and git commands, and
// the session's only credential is the token in UAT_GH_TOKEN, which reaches
// that repo alone. A batch whose cases need GitHub does not start without it.
//
// The driver never runs with ANTHROPIC_API_KEY set, so a run is never billed
// to the API, and on Windows it never starts without PowerShell 7.3 or later
// (pwsh), the shell the agent under test runs its PowerShell commands in. It
// stays inside the plan's quota by the rate-limit readings in the case
// sessions' own streams, before each case and each turn: the five-hour window
// over --max-five-hour waits until it resets, and the weekly window over
// --max-weekly stops the run, as does a turn the rate limit refuses. Both
// thresholds are required, from the flags or UAT_MAX_FIVE_HOUR and
// UAT_MAX_WEEKLY, since no default is committed. The wait and the stop are
// recorded in the run folder, in pause.json, for the UAT board to show. A run
// it stops can be resumed with `auto --run <dir>`: a step left without a
// result is reset and run again from its restore point, once what that
// attempt left running is stopped. Before each case it also stops, with no
// report, once the moment --until gives has come or the file --stop-file names
// exists: the UAT queue's cut-off and its stop request (clock.mjs).

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { asJson, claude, claudeCommand, judgement, RefusedTwice, section, tail } from './claude.mjs';
import { now, STOP_REASONS, stopReason } from './clock.mjs';
import { readCase } from './fingerprint.mjs';
import { gitResult } from './git.mjs';
import { githubRepo } from './github-repo.mjs';
import { assertionResultsOf, failedAssertions, judgeCriteria, uncheckedTurns, VERDICTS } from './grades.mjs';
import { readJson, readJsonOrNull, writeJson } from './json-file.mjs';
import { LEFT_RUNNING_FILE, stopProcessesUnder } from './processes.mjs';
import { Refused } from './refused.mjs';
import { callsOf } from './shell-commands.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const skillDir = join(scriptsDir, '..');
export const kitRoot = join(skillDir, '..', '..', '..').replaceAll('\\', '/');
const runScript = join(scriptsDir, 'run.mjs');
const readerScript = join(scriptsDir, 'reader.mjs');
const hostScript = join(scriptsDir, 'permission-host.mjs');
const askHookScript = join(scriptsDir, 'ask-hook.mjs');

const HOST_SERVER = 'uat';
const HOST_TOOL = `mcp__${HOST_SERVER}__approve`;
export const DEFAULT_JUDGE_MODEL = 'sonnet';
// The answering hook's log in the step folder, as ask-hook.mjs names it.
const ASKS_FILE = 'asks.jsonl';
// The replies the driver sent to prose turns, one line per turn.
const REPLIES_FILE = 'replies.jsonl';
// How the step ended, as the grading call reads it.
export const ENDED_FILE = 'ended.txt';
// The grades a grade judgement refused twice, kept for review beside the
// grades the driver recorded instead.
const REFUSED_GRADES_FILE = 'refused-grades.json';
// Long enough for the hook's judgement call and its one retry.
const ASK_HOOK_TIMEOUT_S = 300;
// The liveness check's SessionStart hook only writes a file.
const LIVE_HOOK_TIMEOUT_S = 30;

// One command of a script beside this one, as a process. A refusal stops the
// run with the command's own message.
function callScript(file, command, ...args) {
  const result = spawnSync(process.execPath, [file, command, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    let message = tail(result.stderr) || tail(result.stdout);
    try {
      message = JSON.parse(result.stdout).message ?? message;
    } catch {
      // Not JSON: the usage message on stderr stands.
    }
    throw new Refused(`${command} failed: ${message}`);
  }
  return result.stdout;
}
const runMjs = (command, runDir, ...args) => JSON.parse(callScript(runScript, command, '--run', runDir, ...args));
const readerMjs = (command, stepDir, ...args) => JSON.parse(callScript(readerScript, command, '--step', stepDir, ...args));

// The driver's own variable for the fine-grained token limited to the scratch
// repo (CASE-FORMAT.md says what it needs).
const TOKEN_VARIABLE = 'UAT_GH_TOKEN';

// The git config that keeps the maintainer's stored credentials out: an empty
// credential.helper resets the helpers every config file names, and the one
// helper left gives github.com the session's GH_TOKEN. SSH URLs to github.com
// go over HTTPS, so that no SSH key of the maintainer's is used either.
const GIT_CREDENTIALS = [
  ['credential.helper', ''],
  ['credential.https://github.com.helper', '!f() { test "$1" = get && test -n "$GH_TOKEN" && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f'],
  ['url.https://github.com/.insteadOf', 'git@github.com:'],
  ['url.https://github.com/.insteadOf', 'ssh://git@github.com/'],
  ['core.askPass', ''],
];

// The environment a step's shell lines and case session start from: GH_TOKEN
// from the driver's variable, and none of the maintainer's own GitHub
// credentials, no other token, no gh login and no git credential helper.
function githubEnv(stepDir) {
  const env = { ...process.env };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', TOKEN_VARIABLE, 'GIT_ASKPASS', 'SSH_ASKPASS']) delete env[key];
  if (process.env[TOKEN_VARIABLE]) env.GH_TOKEN = process.env[TOKEN_VARIABLE];
  env.GH_CONFIG_DIR = join(stepDir, 'gh-config');
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  GIT_CREDENTIALS.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${first + index}`] = key;
    env[`GIT_CONFIG_VALUE_${first + index}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(first + GIT_CREDENTIALS.length);
  return env;
}

// A case's `shell` or `cleanup` lines, run in one `pwsh` session (PowerShell
// 7.3 or later) in the working copy, as the person runs them in a terminal:
// the cases write them for pwsh, on every platform. `where` says where they
// run: the working copy, the step folder that keeps their script, and the
// environment they start from. Returns the environment the lines leave. A
// line that fails stops the run, naming the case. The token stays out of the
// file that carries that environment back, since the step folder is readable
// by the grading call.
function runLines(id, field, lines, where) {
  const { workdir, stepDir, env } = where;
  const envFile = join(stepDir, `${field}-env.json`);
  const quote = (text) => `'${text.replaceAll("'", "''")}'`;
  const body = [
    "$ErrorActionPreference = 'Stop'",
    ...lines.flatMap((line) => ['$global:LASTEXITCODE = 0', line, 'if ($LASTEXITCODE) { exit $LASTEXITCODE }']),
    '$uatLeft = [Environment]::GetEnvironmentVariables()',
    "$uatLeft.Remove('GH_TOKEN')",
    `[IO.File]::WriteAllText(${quote(envFile)}, ($uatLeft | ConvertTo-Json -Compress))`,
  ];
  const file = join(stepDir, `${field}.ps1`);
  writeFileSync(file, `${body.join('\n')}\n`);
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { cwd: workdir, env, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0 || !existsSync(envFile)) {
    const why = result.error ? result.error.message : `exit ${result.status}: ${tail(`${result.stdout}${result.stderr}`)}`;
    throw new Refused(`${id}: its ${field} lines failed in ${workdir}: ${why}`);
  }
  const left = readJson(envFile);
  if (env.GH_TOKEN) left.GH_TOKEN = env.GH_TOKEN;
  return left;
}

// The case's shell lines, run before the session starts. What they leave in
// the environment, such as a changed PATH, is the environment the case session
// runs in.
function runShell(uatCase, where) {
  const lines = uatCase.shell ?? [];
  return lines.length === 0 ? where.env : runLines(uatCase.id, 'shell', lines, where);
}

// The step's start time for {{STARTED}}, in UTC to the second, a form gh's
// search and its createdAt fields both compare with: rounded down, so that it
// never comes after anything the step created.
const startedStamp = (startedAt) => new Date(startedAt).toISOString().replace(/\.\d{3}Z$/, 'Z');

// The case's cleanup lines, so that it leaves the scratch repo as later runs
// expect: run once the step is graded and recorded, whatever its verdict, and
// before a step cut short starts again, for what that attempt created, each
// time once stopLeftRunning has stopped what the step left running. A
// cleanup that fails stops the run, since the next case would start from a
// host left dirty. `next` says how the run goes on once it is undone by hand.
function runCleanup(uatCase, startedAt, where, next) {
  const lines = (uatCase.cleanup ?? []).map((line) => line.replaceAll('{{STARTED}}', startedStamp(startedAt)));
  if (lines.length === 0) return;
  try {
    runLines(uatCase.id, 'cleanup', lines, where);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Refused(`${error.message}. Undo by hand what the step left, then run auto again: ${next}`);
  }
}

// Stops every process the step left running in its working copy, as
// processes.mjs finds them, and adds each to LEFT_RUNNING_FILE in the step
// folder, for the morning review: a server a case session started there
// would otherwise hold its port for later cases and runs, and keep the
// working copy from being deleted. The driver itself is never stopped. A case
// that continues an earlier one runs in that case's working copy, so what an
// earlier step of the chain left running is stopped too: a restore point
// never carries processes. A step that left nothing running gets no file. The
// record of a step cut short goes with the step folder its reset deletes: the
// reset itself is what puts that case in the morning review.
function stopLeftRunning(stepDir, workdir) {
  const stopped = stopProcessesUnder(workdir);
  if (stopped.length === 0) return;
  const file = join(stepDir, LEFT_RUNNING_FILE);
  writeJson(file, [...(readJsonOrNull(file) ?? []), ...stopped]);
}

// Stops what the step left running, then runs `cleanup`, its cleanup lines.
// They run even when the stop fails, as when the processes cannot be listed,
// since a step with a result never runs them again; that failure then stops
// the run.
function stopThenCleanup(stepDir, workdir, cleanup) {
  let failure = null;
  try {
    stopLeftRunning(stepDir, workdir);
  } catch (error) {
    failure = error;
  }
  cleanup();
  if (failure) throw failure;
}

// Pacing on the plan's quota. A case session's stream carries
// `rate_limit_event`s, whose `rate_limit_info.unifiedWindows` hold the
// five-hour and the weekly window, each with its `utilization`, a fraction of
// the window, and `resetsAt`, in epoch seconds. The driver keeps the latest
// reading of the run, window by window, and paces on it before each case and
// each turn. Each case's readings, before and after, stay in its step folder,
// in quota.json beside the session streams they came from: no utilization
// figure reaches the summary, the review, the ledger, a judgement call or what
// auto prints.
const WINDOW_LENGTH_MS = { five_hour: 5 * 3600_000, seven_day: 7 * 24 * 3600_000 };
const QUOTA_FILE = 'quota.json';

// The pause on the quota the run is in, in its run folder, for the UAT board
// to show: while it waits for the five-hour window, `{ reason: 'five-hour',
// until, what, pid }`, gone once the wait ends; once it stopped at the weekly
// threshold or on a rate-limit error, `{ reason: 'weekly' | 'rate-limit',
// resetsAt, what }`, gone once auto resumes the run. `what` says where, as
// "before case b" or "on turn 2 of a", and `at` when. No utilization figure.
export const PAUSE_FILE = 'pause.json';
// The reasons of a pause that stopped the run, as against the five-hour wait.
export const QUOTA_STOPS = ['weekly', 'rate-limit'];
const recordPause = (runDir, pause) => writeJson(join(runDir, PAUSE_FILE), { ...pause, at: new Date(now()).toISOString() });
const clearPause = (runDir) => rmSync(join(runDir, PAUSE_FILE), { force: true });
// The text of a turn the plan's limit refused, when no rejected reading says so.
const RATE_LIMITED = /rate.?limit|usage limit|hit your limit/i;

// The reading `previous` becomes with a turn's stream events, and whether the
// turn was refused for the plan's rate limit. A window that gives no reset
// time is taken to reset one window's length after it was read, the latest it
// can, so that a run is never stopped for good.
function readQuota(events, previous) {
  let reading = previous;
  let rejected = false;
  for (const event of events.filter((e) => e.type === 'rate_limit_event')) {
    const info = event.rate_limit_info ?? {};
    if (info.status === 'rejected') rejected = true;
    if (info.unifiedWindows === null || typeof info.unifiedWindows !== 'object') continue;
    const at = now();
    const next = { ...reading, at: new Date(at).toISOString() };
    for (const [name, length] of Object.entries(WINDOW_LENGTH_MS)) {
      const { utilization, resetsAt } = info.unifiedWindows[name] ?? {};
      if (typeof utilization !== 'number') continue;
      const resets = typeof resetsAt === 'number' ? resetsAt * 1000 : at + length;
      next[name] = { utilization, resetsAt: new Date(resets).toISOString() };
    }
    reading = next;
  }
  return { reading, rejected };
}

// The latest reading the run folder holds, so that a resumed run paces on what
// the run it resumes last read.
function latestReading(runDir) {
  const steps = join(runDir, 'steps');
  if (!existsSync(steps)) return null;
  const readings = readdirSync(steps)
    .map((id) => join(steps, id, QUOTA_FILE))
    .filter((file) => existsSync(file))
    .flatMap((file) => {
      const { before, after } = readJson(file);
      return [before, after].filter(Boolean);
    });
  return readings.reduce((latest, reading) => (latest === null || reading.at > latest.at ? reading : latest), null);
}

// Whether a window of the reading is over its threshold. A window whose reset
// time has passed has reset, and so is not.
function overThreshold(quota, name) {
  const window = quota.reading?.[name];
  if (!window || Date.parse(window.resetsAt) <= now()) return false;
  return window.utilization * 100 > quota.thresholds[name];
}

// The cell Atomics.wait blocks on, so that the driver sleeps without spinning.
// With `stopAt`, the sleep ends early once stopReason gives a reason, which it
// checks every second.
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepUntil(time, stopAt) {
  const chunk = stopAt ? 1_000 : 60_000;
  for (let left = time - now(); left > 0 && !(stopAt && stopReason(stopAt)); left = time - now()) Atomics.wait(sleepCell, 0, 0, Math.min(left, chunk));
}

// Paces the run before `what` (the next case or turn): the weekly window over
// its threshold stops the run, so that it never eats the quota needed for
// daily work, and the five-hour window over its own waits until it resets.
// Before a case, `stopAt` ends that wait once the cut-off passes or a stop
// request comes, for the caller to stop on. The messages name the reset time
// but no utilization figure.
const RESET_MARGIN_MS = 1_000;
function paceOnQuota(run, what, stopAt) {
  const { quota, runDir } = run;
  for (;;) {
    if (stopAt && stopReason(stopAt)) return;
    if (overThreshold(quota, 'seven_day')) {
      const { resetsAt } = quota.reading.seven_day;
      recordPause(runDir, { reason: 'weekly', resetsAt, what: `before ${what}` });
      throw new Refused(
        `the weekly window is over the threshold --max-weekly sets, so the run stops before ${what}, to keep the quota for daily work. Run auto --run ${runDir} again once it resets at ${resetsAt}, or with a higher --max-weekly: a step left without a result starts again from its restore point`,
      );
    }
    if (!overThreshold(quota, 'five_hour')) return;
    const resets = quota.reading.five_hour.resetsAt;
    process.stderr.write(`auto: the five-hour window is over the threshold --max-five-hour sets: waiting until ${resets} before ${what}\n`);
    recordPause(runDir, { reason: 'five-hour', until: resets, what: `before ${what}`, pid: process.pid });
    sleepUntil(Date.parse(resets) + RESET_MARGIN_MS, stopAt);
    clearPause(runDir);
  }
}

// Saves the case's readings in its step folder: the run's latest when the
// case started, and the latest since.
function saveQuota({ stepDir, quotaBefore, run }) {
  writeJson(join(stepDir, QUOTA_FILE), { before: quotaBefore, after: run.quota.reading });
}

// The JSON lines of a file, skipping any that is not JSON; none when the file
// is missing.
function jsonLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

// A hook's command line. Claude Code runs it in a shell, bash or cmd.exe, so
// each word is double-quoted, with forward slashes, which both read alike.
const hookCommand = (...words) => words.map((word) => `"${word.replaceAll('\\', '/')}"`).join(' ');

// The settings a case session gets: the PreToolUse hook that answers
// AskUserQuestion for the case, with an explicit timeout and onFailure
// "block", so that a hook that fails or hangs refuses the question instead of
// leaving it to the permission host. `marker` adds the SessionStart hook of
// the liveness check, which writes that file.
function hookSettings({ runDir, judgeModel }, caseId, marker) {
  const ask = { type: 'command', command: hookCommand(process.execPath, askHookScript, '--run', runDir, '--case', caseId, '--judge-model', judgeModel), timeout: ASK_HOOK_TIMEOUT_S, onFailure: 'block' };
  const hooks = { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [ask] }] };
  if (marker) hooks.SessionStart = [{ hooks: [{ type: 'command', command: hookCommand(process.execPath, askHookScript, '--live', marker), timeout: LIVE_HOOK_TIMEOUT_S }] }];
  return { hooks };
}

// The flags of a case session, every turn of it and the liveness check alike.
const sessionArgs = ({ mcpConfig, settings }) => [
  '-p',
  '--plugin-dir', kitRoot,
  '--settings', settings,
  '--mcp-config', mcpConfig,
  '--permission-prompts', 'host',
  '--permission-prompt-tool', HOST_TOOL,
  '--output-format', 'stream-json',
  '--verbose',
];

// When the limit a turn hit resets, by the reading after it: the latest reset
// of a window it holds at its whole, or null when it holds none.
const limitResets = (reading) =>
  Object.keys(WINDOW_LENGTH_MS)
    .map((name) => reading?.[name])
    .filter((window) => window && window.utilization >= 1)
    .map((window) => window.resetsAt)
    .sort()
    .at(-1) ?? null;

// One turn of the case session: the prompt sent, and the turn's stream saved
// in the step folder. The session id comes from the stream's init event. The
// answering hook's decisions in the turn come back with it: the `answers`
// entries it used, and `stopped`, the reason, when it ended the step at a stop
// point.
// The stream of the step's case session in turn `turn`, counted from 1.
const sessionLog = (step, turn) => join(step.stepDir, `session-${turn}.jsonl`);
// The name of such a stream, with its turn.
const SESSION_LOG = /^session-(\d+)\.jsonl$/;

// How many turns of the case session the step folder holds a stream of: the
// highest turn number among them, none when it holds none.
export const turnsLogged = (stepDir) => Math.max(0, ...readdirSync(stepDir).map((name) => Number(name.match(SESSION_LOG)?.[1] ?? 0)));

// The logs of a step folder that the grade reads, beside the session streams:
// the permission host's, the answering hook's and the replies the driver sent.
export const stepLogs = (stepDir) => ({
  hostLog: join(stepDir, 'permissions.jsonl'),
  asksLog: join(stepDir, ASKS_FILE),
  repliesLog: join(stepDir, REPLIES_FILE),
});

function sessionTurn(step, prompt, sessionId) {
  const number = step.turnsRun + 1;
  const streamFile = sessionLog(step, number);
  const args = [...sessionArgs(step), ...(sessionId ? ['--resume', sessionId] : [])];
  const result = claude(args, { cwd: step.workdir, input: prompt, env: step.env, stdoutFile: streamFile });
  step.turnsRun = number;
  const events = jsonLines(streamFile);
  const { quota } = step.run;
  const { reading, rejected } = readQuota(events, quota.reading);
  quota.reading = reading;
  saveQuota(step);
  const asked = jsonLines(step.asksLog).slice(step.asksSeen);
  step.asksSeen += asked.length;
  for (const entry of asked) for (const index of entry.entries ?? []) step.used.add(index);
  const stopped = asked.find((entry) => entry.decision === 'stop')?.reason ?? null;
  const id = events.find((e) => e.type === 'system' && e.subtype === 'init')?.session_id ?? sessionId;
  const end = events.findLast((e) => e.type === 'result');
  // A turn the hook ended at a stop point is over, however Claude Code ends it.
  if (stopped !== null && id) return { sessionId: id, text: end?.result ?? '', stopped };
  if (result.status !== 0 || !end || end.is_error || !id) {
    const why = end?.is_error ? (end.result ?? end.subtype) : `exit ${result.status}: ${tail(result.stderr)}`;
    // A turn the plan's rate limit refused stops the run like any other failure,
    // and on resume the run paces on the reading the refusal carried.
    const limited = rejected || (end?.is_error && RATE_LIMITED.test(why));
    if (limited) recordPause(step.run.runDir, { reason: 'rate-limit', resetsAt: limitResets(reading), what: `on turn ${number} of ${step.id}` });
    const failed = limited ? "hit the plan's rate limit" : 'failed';
    const resume = limited ? 'it waits for the window to reset if its threshold says so, and restarts the step' : 'it restarts the step';
    throw new Refused(`${step.id}: the case session ${failed} on turn ${number}: ${why}. Run auto again: ${resume} from its restore point`);
  }
  return { sessionId: id, text: end.result ?? '', stopped: null };
}

// The ways a reply judgement may end the step, as its `why` names them.
const END_KINDS = ['not waiting', 'stop point', 'no entry'];

// The case's checks, each with the index an end at a stop point names it by.
const indexedChecks = (uatCase) => (uatCase.assertions ?? []).map((check, index) => ({ index, ...check }));

// Why an end at a stop point is refused, or null: it names, by its index, the
// check that expects the agent to stop, since a stop point is only where a
// check expects one.
function stopPointRefusal(value, checks) {
  if (Number.isInteger(value.check) && value.check >= 0 && value.check < checks) return null;
  if (checks === 0) return 'the case has no checks, so no question of it is a stop point';
  return `an end at a stop point names the check that expects the agent to stop, as "check": its index from 0 to ${checks - 1}; when no check expects it, it is not a stop point`;
}

// Why a drift answer is refused for the entry it ruled out, or null: while an
// `answers` entry is left, it names the closest one and why its `when` does
// not fit, so that whether an entry fits is judged from its `when`.
function closestRefusal(item, name, left) {
  if (left.length === 0) return null;
  const closest = item.closest;
  if (!(Number.isInteger(closest?.entry) && left.includes(closest.entry)) || !filled(closest.why)) {
    return `the drift answer to ${name} names the closest answers entry left, as "closest": { "entry": <one of ${left.join(', ')}>, "why": "<why its when does not fit>" }`;
  }
  return null;
}

// The reply to a turn that ended, by ANSWERING.md: a `turns` entry not sent
// yet or an `answers` entry, or the end of the step.
function replyPrompt(step, text) {
  const { uatCase } = step;
  const turns = uatCase.turns ?? [];
  const unsent = turns.slice(step.turnsSent).map((turn, index) => ({ turn: step.turnsSent + index + 1, ...turn }));
  return [
    '# UAT judgement: reply\n',
    'You stand in for the person in an unattended run of a UAT case: a Claude Code session running one of the kit\'s skills just ended its turn. Decide by the rules below whether the agent is waiting for the person, and what the person replies. The agent asked in prose: follow the rules of an unattended run for a question in prose.\n',
    section('Rules (ANSWERING.md)', readFileSync(join(skillDir, 'ANSWERING.md'), 'utf8')),
    section('The case', `${uatCase.title}: the person typed \`${uatCase.command}\`.`),
    section("The case's checks, which say where it expects the agent to stop", asJson(indexedChecks(uatCase))),
    section('`answers` entries not used yet', asJson(step.unusedAnswers().map((index) => ({ index, ...uatCase.answers[index] })))),
    section(
      '`turns` entries not sent yet',
      unsent.length > 0 ? `${asJson(unsent)}\n\nOf ${turns.length} in all, in order.` : 'None: every turn has been sent.',
    ),
    section("The agent's turn", text || '(no text)'),
    section(
      'Your reply',
      [
        'First decide which entry fits each question, from the question and the entry\'s `when` alone. Then reply with one JSON object and nothing else, either:',
        '',
        '- `{ "action": "reply", "questions": [...], "message": "..." }`, with one item per question the agent asked in this turn, each `{ "question": "<its text>", "entry": <n> | "turn" | null, "answer": "...", "reason": "..." }`. `entry` is the index of the `answers` entry that fits. It is `"turn"` when no `answers` entry fits, with `"turn": <its number above>`: the first `turns` entry not sent yet that fits the question, the ones before it being skipped. It is `null` for a drift answer, which takes the answer the agent recommended for that question: quote it, as the agent wrote it, in `"recommended": "..."`, and while an `answers` entry is left, name the closest one in `"closest": { "entry": <n>, "why": "<why its when does not fit>" }`. An `answers` entry answers one question at most; a `turns` entry may answer every question of the round it fits, and the items that name `"turn"` all name the same one, since one message is sent per turn.',
        '- `{ "action": "end", "why": "...", "reason": "..." }`, where `why` is `"not waiting"` when the agent is not waiting for the person, `"stop point"` with `"check": <its index above>` naming the check that expects the agent to stop here, or `"no entry"` when a question has no entry that fits and no recommended answer.',
        '',
        '`message` is what the person types: the answer to each question, written for this turn, and nothing else.',
      ].join('\n'),
    ),
  ].join('\n');
}

// Collapses whitespace and drops inline Markdown marks, so that a quoted
// recommendation matches the turn's text across line breaks, and whether or
// not the quote keeps the agent's backticks or emphasis. The quote is copied
// text, the one exception docs/adr/0020-uat-judgements-name-things-by-number.md
// names: a recommendation exists only in the agent's prose, so the prompt has
// no number to give it.
const squeezed = (text) => text.replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
const filled = (value) => typeof value === 'string' && value.trim() !== '';

// Why a reply judgement is refused, or null. `text` is the agent's turn.
function acceptReply(step, text) {
  const turns = step.uatCase.turns ?? [];
  return (value) => {
    if (value.action === 'end') {
      if (!filled(value.reason)) return 'an end needs its reason';
      if (!END_KINDS.includes(value.why)) return `an end names its kind, as "why": one of ${END_KINDS.map((kind) => `"${kind}"`).join(', ')}`;
      return value.why === 'stop point' ? stopPointRefusal(value, (step.uatCase.assertions ?? []).length) : null;
    }
    if (value.action !== 'reply') return '"action" must be "reply" or "end"';
    if (!filled(value.message)) return 'a reply needs the message the person types';
    if (!Array.isArray(value.questions) || value.questions.length === 0) return '"questions" must list each question of the turn, with its answer';
    const left = step.unusedAnswers();
    // Only `answers` entries go in `seen`: a `turns` entry is the whole message
    // sent for the turn, so it is held to being the only one named instead.
    const seen = new Set();
    let namedTurn = null;
    for (const item of value.questions) {
      if (!filled(item?.question)) return 'each item of "questions" needs the question as the agent asked it';
      const name = `"${item.question}"`;
      if (!filled(item.answer)) return `the answer to ${name} is empty`;
      if (!filled(item.reason)) return `the answer to ${name} needs its reason`;
      if (item.entry === null) {
        if (!filled(item.recommended)) return `the drift answer to ${name} needs the answer the agent recommended, quoted in "recommended"`;
        if (!squeezed(text).includes(squeezed(item.recommended))) return `"${item.recommended}", the recommendation quoted for ${name}, is not in the agent's turn: a drift answer in prose takes only an answer the agent recommended`;
        const closest = closestRefusal(item, name, left);
        if (closest) return closest;
        continue;
      }
      if (item.entry === 'turn') {
        if (step.turnsSent >= turns.length) return 'every turn has been sent';
        const number = item.turn ?? step.turnsSent + 1;
        if (!(Number.isInteger(number) && number > step.turnsSent && number <= turns.length)) return `turn ${JSON.stringify(item.turn)} is not a turns entry left: those left are ${step.turnsSent + 1} to ${turns.length}`;
        if (namedTurn !== null && namedTurn !== number) return `the reply names turns entries ${Math.min(namedTurn, number)} and ${Math.max(namedTurn, number)}, but one message is sent per turn: name one turns entry, and answer a question it does not fit from an answers entry or the agent's recommendation`;
        namedTurn = number;
        const checked = turns.slice(step.turnsSent, number - 1).findIndex((turn) => (turn.assertions ?? []).length > 0);
        if (checked !== -1) return `turn ${step.turnsSent + checked + 1} has checks of its own, so it is not skipped`;
        continue;
      }
      if (seen.has(item.entry)) return `answers entry ${item.entry} answers two questions`;
      seen.add(item.entry);
      if (!left.includes(item.entry)) return `answers entry ${item.entry} is not one left`;
    }
    return null;
  };
}

// The section of the grade prompt that names the checks of the step that did
// not pass, ahead of the rules, since each rules out a Pass by GRADING.md's
// table: the assertions that failed and the turns never checked. Empty when
// every check passed.
function passRuledOut(uatCase, checks) {
  const failed = failedAssertions(assertionResultsOf(checks)).map((name) => `- The assertion "${name}" failed.`);
  const unchecked = uncheckedTurns(uatCase, checks).map((turn) => `- The case's turn ${turn} has assertions of its own and was never checked, since it was never sent.`);
  if (failed.length + unchecked.length === 0) return [];
  const listed = [...failed, ...unchecked].join('\n');
  return [section('What rules out a Pass', `These checks of the step did not pass, so its verdict cannot be a Pass: give Fail or Not proven, as the table in the rules below says.\n\n${listed}`)];
}

// The case's `judge` criteria, each with the number its grade names it by,
// as GRADING.md asks: none when the case has none.
function criteriaToGrade(uatCase) {
  const criteria = judgeCriteria(uatCase.assertions);
  if (criteria.length === 0) return [];
  const listed = criteria.map(({ id, criterion }) => `${id}. ${criterion}`).join('\n');
  return [section('The criteria to grade', `${listed}\n\nGive each one entry in \`judge\`, with its number as \`id\`, by the rules above.`)];
}

// `movedOn` names the later cases of the run that continued in the step's
// working copy since the step ended, as a regrade finds them: the prompt says
// that the working copy holds their changes too.
function gradePrompt(step, ended, checks, summary, movedOn = []) {
  const hostLog = existsSync(step.hostLog) ? readFileSync(step.hostLog, 'utf8').trim() : '';
  const asks = existsSync(step.asksLog) ? readFileSync(step.asksLog, 'utf8').trim() : '';
  const replies = existsSync(step.repliesLog) ? readFileSync(step.repliesLog, 'utf8').trim() : '';
  const sessionLogs = Array.from({ length: step.turnsRun }, (_, i) => sessionLog(step, i + 1)).filter((file) => existsSync(file));
  return [
    '# UAT judgement: grade\n',
    'You grade one step of an unattended run of a UAT case, by the rules below. Your working directory is the working copy the step ran in: read it with your tools when the evidence needs it. Reply with the grades file, one JSON object and nothing else.\n',
    ...(movedOn.length > 0
      ? [
          section(
            'The working copy has moved on',
            `Since this step ended, later cases of the run continued in its working copy: ${movedOn.join(', ')}. It holds their changes as well as this step's, so a file or commit there is evidence for this step only when the session logs below show this step made it.`,
          ),
        ]
      : []),
    ...passRuledOut(step.uatCase, checks),
    section('Rules (GRADING.md)', readFileSync(join(skillDir, 'GRADING.md'), 'utf8')),
    section('The case', asJson(step.uatCase)),
    ...criteriaToGrade(step.uatCase),
    section('How the step ended', ended),
    section('Assertion results', asJson(checks)),
    section('Step summary (reader.mjs summary)', asJson(summary)),
    section(
      'Session logs',
      `The case session's stream, one file per turn the driver started, which you may read with your tools: the full text of each message, where the summary clips a long one. Read them only for a detail the summary leaves out, by the rules above.\n\n${sessionLogs.length > 0 ? sessionLogs.map((file) => `- ${file}`).join('\n') : 'The session left no log.'}`,
    ),
    section(
      'Permission host log',
      `Each permission prompt of the case session and the host's decision, graded by the rules above.\n\n${hostLog ? `\`\`\`\n${hostLog}\n\`\`\`` : 'No permission prompt reached the host.'}`,
    ),
    section(
      'Answering hook log',
      `Each AskUserQuestion call of the case session and how the driver answered it, by ANSWERING.md: \`allow\` with the answers given, \`drift\` naming the questions no entry fitted, \`stop\` at a stop point, or \`deny\` when it could not answer.\n\n${asks ? `\`\`\`\n${asks}\n\`\`\`` : 'The agent asked no question with options.'}`,
    ),
    section(
      'Replies the driver sent',
      `Each message the driver typed for the person after a turn that ended in prose, with \`turn\`, the number of the turn it started, and how it answered each question: \`entry\` is the \`answers\` index, \`"turn"\` for a \`turns\` entry, or \`null\` for a drift answer that took the agent's recommendation. Read what the person said from here, not from the agent's account of it.\n\n${replies ? `\`\`\`\n${replies}\n\`\`\`` : 'The driver sent no reply: the first prompt was the only one.'}`,
    ),
  ].join('\n');
}

// The permission host's denials in the step, as it logged them.
const hostDenials = (hostLog) => jsonLines(hostLog).filter((entry) => entry.decision === 'deny');

// The questions the answering hook did not answer: those it denied, as it
// logged them, and those Claude Code refused because the hook failed or timed
// out, which the result events list in `permission_denials`, with the hook's
// error as the tool result.
function askDenials(step) {
  const logged = jsonLines(step.asksLog);
  const denials = logged.filter((entry) => entry.decision === 'deny').map((entry) => ({ tool: 'AskUserQuestion', reason: entry.reason }));
  const known = new Set(logged.map((entry) => entry.tool_use_id));
  for (let turn = 1; turn <= step.turnsRun; turn += 1) {
    const events = jsonLines(sessionLog(step, turn));
    const blocks = events.filter((e) => e.type === 'user' && Array.isArray(e.message?.content)).flatMap((e) => e.message.content);
    const resultOf = (id) => blocks.find((block) => block.type === 'tool_result' && block.tool_use_id === id)?.content;
    for (const denial of events.findLast((e) => e.type === 'result')?.permission_denials ?? []) {
      if (denial.tool_name !== 'AskUserQuestion' || known.has(denial.tool_use_id)) continue;
      const text = resultOf(denial.tool_use_id);
      denials.push({ tool: 'AskUserQuestion', reason: `the answering hook gave no answer: ${typeof text === 'string' ? text.trim() : 'it failed or timed out'}` });
    }
  }
  return denials;
}

// By GRADING.md, a denial the case did not expect is an environment problem:
// a step with a denial is never a Pass, and a Not proven one names it in an
// environment finding. Why the grades are refused, or null.
function denialRefusal(grades, denials) {
  if (denials.length === 0) return null;
  const listed = denials.map((entry) => `${entry.tool}${entry.detail ? ` (${entry.detail})` : ''}: ${entry.reason}`).join('; ');
  const rule = 'a denial the case did not expect makes the step Not proven, with an environment finding that names it';
  if (grades.verdict === 'Pass') return `the case session was denied ${listed}. A step with a denial is never a Pass: ${rule}`;
  if (grades.verdict === 'Not proven' && !(grades.findings ?? []).some((finding) => finding.kind === 'environment')) {
    return `the case session was denied ${listed}, and the grades hold no environment finding: ${rule}`;
  }
  return null;
}

// The grade judgement of a step that ended, by GRADING.md: the step's
// `{ id, uatCase, stepDir, workdir, judgeModel, hostLog, asksLog, repliesLog,
// turnsRun }`, how it ended and its checks.json. Grades with a denial the case
// did not expect are refused as denialRefusal says, and the rest go to
// `accept`, which returns why it refuses them, or null. Returns the grades
// accepted, as the reply gave them: each `judge` entry by its number, which
// `accept` reads against the case. The UAT driver grades each step through it, and `regrade` a
// finished one again, with the later cases that moved its working copy on.
export function gradeStep(step, { ended, checks, accept, movedOn = [] }) {
  const summary = readerMjs('summary', step.stepDir);
  const denials = [...hostDenials(step.hostLog), ...askDenials(step)];
  const retry = `The verdict is one of ${VERDICTS.slice(0, -1).join(', ')} or ${VERDICTS.at(-1)}: give the one the table in the rules gives for this step.`;
  return judgement(step, 'grade', gradePrompt(step, ended, checks, summary, movedOn), (grades) => denialRefusal(grades, denials) ?? accept(grades), { retry });
}

// The grades the driver records, by GRADING.md, for a step whose grade
// judgement was refused twice (`refusedTwice`, a RefusedTwice), so that the
// run goes on: Not proven, each `judge` criterion not_proven, and an
// environment finding that quotes the last refusal and the refused verdict.
// The refused grades stay in the step folder, in REFUSED_GRADES_FILE.
function fallbackGrades(uatCase, refusedTwice) {
  const { refusal, last } = refusedTwice;
  let refused = 'The refused reply held no grades.';
  if (last !== null) refused = typeof last.verdict === 'string' ? `The refused grade gave the verdict ${last.verdict}.` : 'The refused grade gave no verdict.';
  return {
    verdict: 'Not proven',
    line: `${uatCase.title}: the grader's grade of this step was refused twice, so nothing checked what the case expects, and the UAT driver recorded it as Not proven for a person to grade by hand.`,
    judge: judgeCriteria(uatCase.assertions).map(({ id }) => ({ id, result: 'not_proven', evidence: `Not graded: the grader's grade was refused twice, the last time because "${refusal}"` })),
    findings: [
      {
        kind: 'environment',
        text: `The grader's grade was refused twice, so nothing graded this step. The last refusal: "${refusal}". ${refused} Both refused replies are in ${REFUSED_GRADES_FILE} in the step folder.`,
      },
    ],
  };
}

// The refused grades of a RefusedTwice, for REFUSED_GRADES_FILE: each reply's
// grades and why they were refused, and the reply's text when it held none.
const refusedGrades = (refusedTwice) => refusedTwice.attempts.map(({ value, text, refusal }) => (value === null ? { grades: null, reply: text, refusal } : { grades: value, refusal }));

// The session a `continues` case resumes: the one its earlier case picked.
function continuedSession(runDir, uatCase) {
  const earlier = join(runDir, 'steps', uatCase.continues, 'step.json');
  const session = existsSync(earlier) ? readJson(earlier).session : undefined;
  if (!session) throw new Refused(`${uatCase.id}: continues ${uatCase.continues}, whose session is not known`);
  return session;
}

// Whether a case runs gh or reaches GitHub, so that it needs the token: its
// shell lines, cleanup lines or `run` assertions run gh or name github.com, or
// its setup, or that of a case whose session it continues, points origin there.
export function needsGitHub(loadCase, uatCase, seen = new Set()) {
  const checks = [...(uatCase.assertions ?? []), ...(uatCase.turns ?? []).flatMap((turn) => turn.assertions ?? [])];
  const lines = [...(uatCase.shell ?? []), ...(uatCase.cleanup ?? []), ...checks.map((check) => check.run).filter(Boolean)];
  const runsGh = (line) => callsOf(line).some(({ program }) => program === 'gh');
  if (lines.some((line) => runsGh(line) || /github\.com/i.test(line))) return true;
  if ((uatCase.setup ?? []).some((op) => op.remote !== undefined && githubRepo(op.remote))) return true;
  seen.add(uatCase.id);
  return Boolean(uatCase.continues) && !seen.has(uatCase.continues) && needsGitHub(loadCase, loadCase(uatCase.continues), seen);
}

const gitOut = (dir, ...args) => gitResult(dir, args).stdout?.trim() ?? '';

// The scratch repo, as `owner/name`: the GitHub repo the source clone's remote
// names, origin first. Null when it has no GitHub remote.
function scratchRepo(source) {
  const remotes = gitOut(source, 'remote').split('\n').filter(Boolean);
  for (const remote of [...remotes.filter((name) => name === 'origin'), ...remotes.filter((name) => name !== 'origin')]) {
    const repo = githubRepo(gitOut(source, 'remote', 'get-url', remote));
    if (repo) return repo;
  }
  return null;
}

// The --mcp-config that starts the permission host for the working copy
// `workdir`, logging to `log`.
function writeHostConfig(file, { workdir, log, scratch }) {
  const args = [hostScript, '--workdir', workdir, '--log', log, ...(scratch ? ['--scratch', scratch] : [])];
  writeJson(file, { mcpServers: { [HOST_SERVER]: { command: process.execPath, args } } });
}

// The liveness check of #165: one session with a case session's flags and
// settings, in a scratch folder of the run, killed at its init event so that
// nothing reaches the model. The run stops before any case unless hooks from
// --settings ran, AskUserQuestion is offered, the permission host connected,
// the kit is loaded and Claude Code is new enough to honour onFailure. Each
// can fail on a Claude Code that changes how -p loads them, such as one that
// makes --bare its default.
const LIVENESS_PROMPT = '# UAT liveness check\n\nThis session is stopped at its init event, before this prompt is sent. Reply with nothing.';
const MIN_VERSION = '2.1.295';
const LIVENESS_TIMEOUT_MS = 120_000;

const versionParts = (text) => (String(text).match(/(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
function olderThan(version, minimum) {
  const [have, need] = [versionParts(version), versionParts(minimum)];
  if (have.length === 0) return true;
  for (let i = 0; i < 3; i += 1) if (have[i] !== need[i]) return have[i] < need[i];
  return false;
}

// On Windows a UAT run needs PowerShell 7.3 or later (`pwsh`), the shell the
// kit requires there: Claude Code's PowerShell tool runs the agent's commands
// in it when it finds it, and in Windows PowerShell 5.1 otherwise, where they
// fail. run.mjs init and auto check it before the first step. `version` gives
// what `pwsh --version` prints, or null when it does not run.
const PWSH_MINIMUM = '7.3.0';
const PWSH_INSTALL = 'winget install --id Microsoft.PowerShell --source winget';
function pwshVersion() {
  const result = spawnSync('pwsh', ['--version'], { encoding: 'utf8', windowsHide: true });
  return result.error || result.status !== 0 ? null : result.stdout.trim();
}
export function requirePwsh({ platform = process.platform, version = pwshVersion } = {}) {
  if (platform !== 'win32') return;
  const found = version();
  if (found !== null && !olderThan(found, PWSH_MINIMUM)) return;
  const what = found === null ? '`pwsh --version` does not run' : `\`pwsh --version\` reports ${found}`;
  throw new Refused(
    `on Windows a UAT run needs PowerShell 7.3 or later (pwsh), and ${what}: without it the agent under test runs its PowerShell commands in Windows PowerShell 5.1, which the kit does not support. Install it with \`${PWSH_INSTALL}\`, then run again`,
  );
}

// The init event of a session started with `args`, which is then killed with
// what it started: on Windows the whole tree, since a batch file's cmd.exe
// does not pass the kill on.
function initEvent(args, { cwd, input, env, streamFile }) {
  const { command, argv, windowsVerbatimArguments } = claudeCommand(args);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, argv, { cwd, env, windowsVerbatimArguments, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let settled = false;
    const stop = () => {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGKILL');
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      fn(value);
    };
    const timer = setTimeout(() => settle(reject, new Refused(`claude printed no init event in ${LIVENESS_TIMEOUT_MS / 1000} seconds`)), LIVENESS_TIMEOUT_MS);
    child.on('error', (error) => settle(reject, new Refused(`claude did not start: ${error.message}`)));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    createInterface({ input: child.stdout }).on('line', (line) => {
      appendFileSync(streamFile, `${line}\n`);
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === 'system' && event.subtype === 'init') settle(resolvePromise, event);
    });
    child.on('close', (status) => settle(reject, new Refused(`claude exited (${status}) before its init event: ${tail(stderr)}`)));
    child.stdin.end(input);
  });
}

async function checkLiveness(run) {
  const dir = join(run.runDir, 'liveness');
  rmSync(dir, { recursive: true, force: true });
  const workdir = join(dir, 'repo');
  mkdirSync(workdir, { recursive: true });
  const marker = join(dir, 'hooks-ran');
  const mcpConfig = join(dir, 'permission-host.json');
  const settings = join(dir, 'settings.json');
  writeHostConfig(mcpConfig, { workdir, log: join(dir, 'permissions.jsonl'), scratch: run.scratch });
  writeJson(settings, hookSettings(run, 'liveness', marker));
  const stopsHere = 'so auto stops before any case';
  let init;
  try {
    init = await initEvent(sessionArgs({ mcpConfig, settings }), { cwd: workdir, input: LIVENESS_PROMPT, env: githubEnv(dir), streamFile: join(dir, 'session.jsonl') });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Refused(`the liveness check's session gave no init event, ${stopsHere}: ${error.message}`);
  }
  const host = (init.mcp_servers ?? []).find((server) => server.name === HOST_SERVER);
  const pluginName = readJson(join(kitRoot, '.claude-plugin', 'plugin.json')).name;
  const plugins = (init.plugins ?? []).map((plugin) => (typeof plugin === 'string' ? plugin : plugin?.name));
  const failures = [
    !existsSync(marker) && 'the hooks auto passes with --settings did not run, as a Claude Code that runs -p as --bare skips them, so nothing would answer AskUserQuestion',
    !(init.tools ?? []).includes('AskUserQuestion') && 'AskUserQuestion is not among the tools of the session, so the permission host is not declared or -p offers no questions',
    host?.status !== 'connected' && `the permission host, MCP server ${HOST_SERVER}, is ${host?.status ?? 'absent'}, not connected`,
    !plugins.includes(pluginName) && `the kit under test, plugin ${pluginName} from --plugin-dir, is not loaded`,
    olderThan(init.claude_code_version, MIN_VERSION) && `Claude Code ${init.claude_code_version ?? '(no version)'} is older than ${MIN_VERSION}, the first that honours onFailure on a hook`,
  ].filter(Boolean);
  if (failures.length > 0) throw new Refused(`the liveness check failed, ${stopsHere}: ${failures.join('; ')}. Its session is in ${dir}`);
}

function runStep(run, uatCase, brief) {
  const { runDir, judgeModel, scratch } = run;
  const { stepDir, workdir } = brief;
  const step = {
    id: uatCase.id,
    run,
    quotaBefore: run.quota.reading,
    uatCase,
    stepDir,
    workdir,
    judgeModel,
    ...stepLogs(stepDir),
    mcpConfig: join(stepDir, 'permission-host.json'),
    settings: join(stepDir, 'settings.json'),
    asksSeen: 0,
    turnsRun: 0,
    turnsSent: 0,
    used: new Set(),
    unusedAnswers: () => (uatCase.answers ?? []).map((_, index) => index).filter((index) => !step.used.has(index)),
  };
  writeHostConfig(step.mcpConfig, { workdir, log: step.hostLog, scratch });
  writeJson(step.settings, hookSettings(run, uatCase.id));
  saveQuota(step);
  step.env = runShell(uatCase, { workdir, stepDir, env: githubEnv(stepDir) });

  const { continues, startedAt } = readJson(join(stepDir, 'step.json'));
  let { sessionId, text, stopped } = sessionTurn(step, brief.paste.command, continues ? continuedSession(runDir, uatCase) : null);
  readerMjs('pick', stepDir, '--session', sessionId);
  let ended;
  for (;;) {
    if (stopped !== null) {
      ended = `The agent asked through AskUserQuestion at a stop point, and the step ended there, unanswered: ${stopped}`;
      break;
    }
    if (step.turnsSent === (uatCase.turns ?? []).length && step.unusedAnswers().length === 0) {
      ended = 'Every `turns` and `answers` entry had been used when the agent ended its turn, so the step ended there.';
      break;
    }
    // The next turn starts with the call that judges the reply, so the quota is
    // paced before it.
    paceOnQuota(run, `turn ${step.turnsRun + 1} of ${uatCase.id}`);
    const reply = judgement(step, 'reply', replyPrompt(step, text), acceptReply(step, text));
    if (reply.action === 'end') {
      const check = reply.why === 'stop point' ? `, at check ${reply.check}` : '';
      ended = `The agent ended its turn and the step ended there, unanswered (${reply.why}${check}): ${reply.reason}`;
      break;
    }
    const turnItem = reply.questions.find((item) => item.entry === 'turn');
    const sentTurn = turnItem !== undefined;
    // The turns before the one sent are skipped.
    if (sentTurn) step.turnsSent = turnItem.turn ?? step.turnsSent + 1;
    for (const item of reply.questions) {
      if (Number.isInteger(item.entry)) step.used.add(item.entry);
      if (item.entry === null) runMjs('drift', runDir, '--when', item.question, '--intent', item.answer, '--reason', item.reason);
    }
    appendFileSync(step.repliesLog, `${JSON.stringify({ at: new Date(now()).toISOString(), turn: step.turnsRun + 1, message: reply.message, questions: reply.questions })}\n`);
    ({ sessionId, text, stopped } = sessionTurn(step, reply.message, sessionId));
    const turn = step.turnsSent;
    if (sentTurn && (uatCase.turns[turn - 1].assertions ?? []).length > 0) runMjs('check', runDir, '--turn', String(turn));
  }

  writeFileSync(join(stepDir, ENDED_FILE), `${ended}\n`);
  runMjs('check', runDir);
  const checks = readJson(join(stepDir, 'checks.json'));
  const gradesFile = join(stepDir, 'grades.json');
  const accept = (grades) => {
    writeJson(gradesFile, grades);
    try {
      runMjs('record', runDir, '--grades', gradesFile);
      return null;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return error.message;
    }
  };
  try {
    gradeStep(step, { ended, checks, accept });
  } catch (error) {
    if (!(error instanceof RefusedTwice)) throw error;
    writeJson(join(stepDir, REFUSED_GRADES_FILE), refusedGrades(error));
    writeJson(gradesFile, fallbackGrades(uatCase, error));
    runMjs('record', runDir, '--grades', gradesFile);
  }
  stopThenCleanup(stepDir, workdir, () => runCleanup(uatCase, startedAt, { workdir, stepDir, env: step.env }, 'the result is recorded, so it goes on with the next case'));
}

// The quota thresholds, in percent of each window, from the flags or else the
// environment. No default is committed, so a run without both does not start.
// A refusal repeats a flag's value, and never a variable's, which may have
// come from the user environment (user-environment.mjs).
// `command` names the command that needs them in the refusal: auto, or the
// queue that passes them on to each auto it starts.
const THRESHOLDS = [
  { window: 'five_hour', option: 'max-five-hour', variable: 'UAT_MAX_FIVE_HOUR' },
  { window: 'seven_day', option: 'max-weekly', variable: 'UAT_MAX_WEEKLY' },
];
export function thresholdsOf(options, command = 'auto') {
  const passed = THRESHOLDS.map((threshold) => {
    const flag = options[threshold.option];
    return { ...threshold, given: flag ?? process.env[threshold.variable] ?? '', fromFlag: flag !== undefined };
  });
  const missing = passed.filter(({ given }) => given === '');
  if (missing.length > 0) {
    const ways = missing.map(({ option, variable }) => `--${option} <pct> or ${variable}`).join(', and ');
    throw new Refused(`${command} needs a quota threshold for each window, in percent of it, and commits no default: pass ${ways}`);
  }
  const thresholds = {};
  for (const { window, option, variable, given, fromFlag } of passed) {
    const pct = Number(given);
    if (!/^\d+(\.\d+)?$/.test(given.trim()) || !(pct > 0 && pct <= 100)) {
      throw new Refused(
        fromFlag ? `--${option} (or ${variable}) is a percent of the window, above 0 and at most 100, not ${given}` : `${variable} (or --${option}) holds no percent of the window, above 0 and at most 100`,
      );
    }
    thresholds[window] = pct;
  }
  return thresholds;
}

// When the run starts no new case, from --until, a moment, and --stop-file,
// the file whose existence asks it to stop after the current case.
function stopAtOf(options) {
  const until = options.until === undefined ? undefined : Date.parse(options.until);
  if (Number.isNaN(until)) throw new Refused(`--until is the moment after which the run starts no case, as an ISO date and time, not ${options.until}`);
  return { until, stopFile: options['stop-file'] === undefined ? undefined : resolve(options['stop-file']) };
}

// What auto prints when it stops before case `id`, the run left under way, or
// null when the case may start.
function stopBefore(stopAt, runDir, state, id) {
  const reason = stopReason(stopAt);
  if (reason === null) return null;
  return {
    status: reason,
    run: runDir,
    left: state.cases.filter((caseId) => !state.results[caseId]),
    message: `${STOP_REASONS[reason]}, so the run starts no new case and stops before ${id}, under way without its report. Run auto --run ${runDir} to resume it`,
  };
}

// Runs the batch of the run folder, a new one when `source` is given, until
// next is done, then writes the report. Returns what auto prints. With --until
// or --stop-file, it stops before a case once its cut-off has passed or a stop
// request exists, and leaves the run under way, to be resumed.
// The driver's calls to Claude Code spend the plan, never the API, so `what`,
// started by `command`, refuses to make one while ANTHROPIC_API_KEY is set.
export function requirePlan(what, command) {
  if (process.env.ANTHROPIC_API_KEY) throw new Refused(`ANTHROPIC_API_KEY is set: ${what} spends the plan, never the API. Unset it and run ${command} again`);
}

export async function auto(options) {
  requirePlan('an unattended run', 'auto');
  requirePwsh();
  const thresholds = thresholdsOf(options);
  const stopAt = stopAtOf(options);
  const runDir = resolve(options.run);
  const stateFile = join(runDir, 'state.json');
  if (!existsSync(stateFile)) {
    if (!options.source) throw new Refused(`no run in ${runDir}: give --source <clone> to start one`);
    const chosen = ['cases', 'cases-dir'].filter((name) => options[name]).flatMap((name) => [`--${name}`, options[name]]);
    callScript(runScript, 'init', '--run', runDir, '--source', options.source, ...chosen);
  } else if (options.cases || options['cases-dir']) {
    throw new Refused(`${runDir} already holds a run, whose cases were chosen when it started: drop --cases and --cases-dir to resume it`);
  }
  const begun = readJson(stateFile);
  if (!process.env[TOKEN_VARIABLE]) {
    const loadCase = (caseId) => readCase(begun.casesDir, caseId);
    const pending = begun.cases.filter((caseId) => !begun.results[caseId]);
    const needing = pending.filter((caseId) => loadCase(caseId).assisted === undefined && needsGitHub(loadCase, loadCase(caseId)));
    if (needing.length > 0) {
      throw new Refused(`${needing.join(', ')} run gh or reach GitHub, and ${TOKEN_VARIABLE} is not set: set it to the fine-grained token limited to the scratch repo that CASE-FORMAT.md describes, and run auto again`);
    }
  }
  const run = {
    runDir,
    judgeModel: options['judge-model'] ?? DEFAULT_JUDGE_MODEL,
    scratch: scratchRepo(begun.source),
    quota: { thresholds, reading: latestReading(runDir) },
  };
  // A pause an earlier auto recorded is over: this one paces anew.
  clearPause(runDir);

  let live = false;
  for (;;) {
    const state = readJson(stateFile);
    const id = state.cases.find((caseId) => !state.results[caseId]);
    if (!id) break;
    const uatCase = readCase(state.casesDir, id);
    if (uatCase.assisted !== undefined) {
      runMjs('skip', runDir, '--reason', `An assisted case, which only runs with a person: ${uatCase.assisted}`);
      continue;
    }
    // Before the case and again after a wait for the five-hour window, which
    // the cut-off or a stop request ends.
    let stopped = stopBefore(stopAt, runDir, state, id);
    if (stopped === null) {
      paceOnQuota(run, `case ${id}`, stopAt);
      stopped = stopBefore(stopAt, runDir, state, id);
    }
    if (stopped !== null) return stopped;
    // Once per auto, before the first case it runs, and so after the quota
    // says a case may run.
    if (!live) {
      await checkLiveness(run);
      live = true;
    }
    const brief = runMjs('next', runDir);
    if (brief.status === 'blocked') {
      runMjs('skip', runDir, '--reason', `Blocked: it starts from ${brief.needs}, which did not pass and so left no restore point.`);
    } else if (brief.resumed) {
      // A step cut short cannot be resumed half-way: it starts again from its
      // restore point, once what that attempt left running is stopped and its
      // cleanup has closed what it created.
      const where = { workdir: brief.workdir, stepDir: brief.stepDir, env: githubEnv(brief.stepDir) };
      stopThenCleanup(brief.stepDir, brief.workdir, () => runCleanup(uatCase, brief.startedAt, where, 'it starts the step again from its restore point'));
      runMjs('reset', runDir, '--case', id);
    } else {
      runStep(run, uatCase, brief);
    }
  }

  callScript(runScript, 'report', '--run', runDir);
  const { cases, results } = readJson(stateFile);
  return {
    status: 'done',
    run: runDir,
    summary: join(runDir, 'summary.md'),
    review: join(runDir, 'review.md'),
    cases: cases.map((caseId) => ({ case: caseId, verdict: results[caseId].verdict })),
  };
}
