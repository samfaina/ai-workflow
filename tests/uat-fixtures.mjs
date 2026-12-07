// Helpers shared by the UAT tests: synthetic session-log entries, a fake
// Claude Code config folder, steps for the reader to look at, the fakes and
// kits the driver and the queue run against, and the bounded start of every
// process a test waits for or blocks on: a UAT test file starts none of its
// own (#319). Not a test file itself. No real session log is ever committed.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { json, repoRoot } from './fixtures.mjs';

export const skillDir = join(repoRoot, '.claude', 'skills', 'uat');
export const readerCli = join(skillDir, 'scripts', 'reader.mjs');
export const runScript = join(skillDir, 'scripts', 'run.mjs');

export const EXIT_UNRECOGNIZED = 3;

// The Windows user environment, which the board, the queue and auto read each
// UAT variable missing from their own environment from
// (user-environment.mjs), faked: the JSON file UAT_USER_ENVIRONMENT names
// stands in for it, on every platform. No test reads the real one: each test
// process, and all it starts, has an empty fake, unless a test writes its own
// with fakeUserEnvironment.
process.env.UAT_USER_ENVIRONMENT = join(repoRoot, 'tests', 'uat-no-user-environment.json');

// A fake user environment in `root` that holds `variables`, as the
// environment entry that names it.
export function fakeUserEnvironment(root, variables) {
  const file = join(root, 'user-environment.json');
  writeFileSync(file, JSON.stringify(variables));
  return { UAT_USER_ENVIRONMENT: file };
}

export function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uat-')));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

// One line of a session log per helper. Timestamps default to well after the
// step's start, so a test only states one when the order against it matters.
const AFTER = '2026-01-01T10:00:00.000Z';
export const STEP_START = '2026-01-01T09:00:00.000Z';
export const BEFORE = '2026-01-01T08:00:00.000Z';

const base = (type, at = AFTER, extra = {}) => ({ type, timestamp: at, isSidechain: false, uuid: `${type}-${Math.random()}`, ...extra });

export const log = {
  command: (name, args = '', at) =>
    base('user', at, { message: { role: 'user', content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>` } }),
  userText: (text, at, extra) => base('user', at, { message: { role: 'user', content: text }, ...extra }),
  ask: (id, questions, at, extra) =>
    base('assistant', at, {
      message: { id: `msg-${id}`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions } }] },
      ...extra,
    }),
  answer: (id, answers, at) =>
    base('user', at, {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] },
      toolUseResult: { answers },
    }),
  tool: (id, name, input, at) =>
    base('assistant', at, { message: { id: `msg-${id}`, role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } }),
  toolResult: (id, content, isError = false, at) =>
    base('user', at, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } }),
  // A message's text that a tool call follows: Claude Code logs each content
  // block of one message as an entry of its own, sharing the message id.
  text: (messageId, text, at) => base('assistant', at, { message: { id: messageId, role: 'assistant', stop_reason: null, content: [{ type: 'text', text }] } }),
  endTurn: (messageId, text, at, extra) =>
    base('assistant', at, { message: { id: messageId, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra }),
  housekeeping: () => ({ type: 'last-prompt', leafUuid: 'x', sessionId: 's' }),
};

export const question = (header, labels = ['A', 'B']) => ({
  header,
  question: `${header}?`,
  multiSelect: false,
  options: labels.map((label) => ({ label, description: `${label} described` })),
});

export const lines = (...entries) => entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';

// A working copy's folder and its log folder under a fake config dir, with a
// step.json pointing at it. `session` writes one log named `<id>.jsonl`.
export function makeStep(t, { startedAt = STEP_START, continues = false } = {}) {
  const root = tempDir(t);
  const workdir = join(root, 'work_dir.x');
  const stepDir = join(root, 'step');
  const configDir = join(root, 'config');
  mkdirSync(workdir, { recursive: true });
  mkdirSync(stepDir, { recursive: true });
  const projectDir = join(configDir, 'projects', workdir.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(stepDir, 'step.json'), json({ case: 'c', workdir, startedAt, continues }));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  return {
    stepDir,
    workdir,
    projectDir,
    env,
    writeSession: (id, content) => writeFileSync(join(projectDir, `${id}.jsonl`), content),
    appendSession: (id, content) => appendFileSync(join(projectDir, `${id}.jsonl`), content),
  };
}

export function reader(step, ...args) {
  const result = runBounded(process.execPath, [readerCli, ...args], { env: step.env });
  let output = null;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    // Left null: the test asserts on status and stderr instead.
  }
  return { status: result.status, output, stdout: result.stdout, stderr: result.stderr };
}

// Starts a watch that keeps running; resolves when it exits, and rejects when
// it outlives the limit on a process a test starts.
export function startWatch(step, ...args) {
  const { exited } = startBounded(process.execPath, [readerCli, 'watch', '--step', step.stepDir, ...args], { env: step.env });
  return exited.then(({ status, stdout }) => ({ status, output: JSON.parse(stdout), at: Date.now() }));
}

// The longest a process a UAT test starts may run: well above the slowest
// healthy one, a queue of about 12 s on Windows CI, and well below the CI
// job's limit, so that a hang fails its test in minutes and names itself
// (#311).
export const PROCESS_LIMIT_MS = 2 * 60_000;

// Kills `child` and every process it started, as a crash or a closed terminal
// would. On POSIX it reaches what the child started only when the child was
// started detached, as the leader of a process group of its own, and then
// does even once the child itself has exited. On Windows taskkill finds them
// only through a child still running.
export function killTree(child) {
  if (process.platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 30_000 });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // No such group: the child was not started detached, or it and all it started have ended.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

// Starts `command` with `args` as a process a test waits for, for up to
// `limit` ms. `exited` resolves with its exit `status`, `signal`, `stdout` and
// `stderr` once it has ended and its output closed. Past `limit` it is killed
// with every process it started, and `exited` rejects with an error that says
// it did not exit in time and names its command line, so that the hang fails
// that test alone and is never read as an exit status. `input` goes to its
// stdin; `stdin: 'pipe'` keeps its stdin open for the test to write.
export function startBounded(command, args, { input, stdin = input === undefined ? 'ignore' : 'pipe', limit = PROCESS_LIMIT_MS, ...options } = {}) {
  // On POSIX a group of its own, so that killTree reaches what it starts.
  const child = spawn(command, args, { ...options, stdio: [stdin, 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  if (input !== undefined) child.stdin.end(input);
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      killTree(child);
      reject(notExited(command, args, limit, 'it and every process it started'));
    }, limit);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
  // A test that has not awaited it yet still sees the rejection when it does,
  // and one that never does is not failed by it as an unhandled rejection.
  exited.catch(() => {});
  return { child, exited };
}

// Runs `command` with `args` as a process a test blocks on, for up to `limit`
// ms, and returns what spawnSync returns, its output as text unless `options`
// say otherwise. Past `limit` the process is killed, though not what it
// started, and this throws an error that says it did not exit in time and
// names its command line, so that the hang fails that test alone and is never
// read as an exit status. A blocked test runs no timer of its own, so this
// limit is the only one it has.
export function runBounded(command, args = [], { limit = PROCESS_LIMIT_MS, ...options } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options, timeout: limit, killSignal: 'SIGKILL' });
  if (result.error?.code === 'ETIMEDOUT') throw notExited(command, args, limit, 'it');
  return result;
}

// The error of a process a test started, `command` with `args`, that it
// killed past its `limit` ms: it names the command line and says what the
// test `killed`.
const notExited = (command, args, limit, killed) => new Error(`\`${[command, ...args].join(' ')}\` did not exit within ${limit / 1000} s, so the test killed ${killed}`);

// Resolves once `ready()`, or the promise it returns, holds, checking every
// 50 ms for up to a minute.
export async function until(ready, what) {
  for (const started = Date.now(); !(await ready()); await new Promise((resolve) => setTimeout(resolve, 50))) {
    if (Date.now() - started > 60_000) throw new Error(`timed out waiting for ${what}`);
  }
}

// A trailing object holds environment variables for that one call.
export function git(dir, ...args) {
  const env = typeof args.at(-1) === 'object' ? args.pop() : {};
  const result = runBounded('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const fakeClaudeScript = join(repoRoot, 'tests', 'uat-fake-claude.mjs');
const fakeGhScript = join(repoRoot, 'tests', 'uat-fake-gh.mjs');

// Puts `bin` first on the PATH of `env`.
function withBin(env, bin) {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  return { ...env, [pathKey]: `${bin}${delimiter}${env[pathKey] ?? ''}` };
}

// Writes `name` and `name.cmd` in `bin`, each running `script` with node.
function writeShim(bin, name, script) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
}

// The JSON lines of a calls file a fake writes, none before its first call.
// Only a line that ends in a newline counts: the text after the last newline
// is a line the fake is still writing, which a later read returns (#261).
export const jsonLinesOf = (file) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .slice(0, -1)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

// The time a test on a fixed clock sets it to: on a whole second, so that
// the fake claude's resetsAt, which it rounds up to its second, is exact.
export const FIXED_TIME = new Date('2026-03-04T05:06:07.000Z');

// The ISO time `seconds` after FIXED_TIME.
export const fixedTimePlus = (seconds) => new Date(FIXED_TIME.getTime() + seconds * 1000).toISOString();

// Each ISO time `text` holds, as the UAT scripts and the fake claude write them.
export const timesIn = (text) => text.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g) ?? [];

// The clock a test injects through UAT_CLOCK: a file in `root` holding the
// time it is, `at` when given, which `set` moves. `env` is `base` with
// UAT_CLOCK naming the file, which the processes a run starts inherit, so that
// all of them read it. A move replaces the file whole, so that a process that
// reads it meanwhile never sees it empty.
export function injectedClock({ root }, base, at) {
  const file = join(root, 'clock');
  const set = (date) => {
    writeFileSync(`${file}.next`, date.toISOString());
    renameSync(`${file}.next`, file);
  };
  if (at !== undefined) set(at);
  return { file, env: { ...base, UAT_CLOCK: file }, set };
}

// Puts a fake `claude` that replays `script` first on PATH, in `root`. Given
// the `clock` of a run on a fixed clock, its environment reads that clock, so
// that the run, the fake and all they start see only the times the test chose.
export function fakeClaude({ root, clock }, script) {
  const dir = join(root, 'fake');
  const bin = join(dir, 'bin');
  const scriptFile = join(dir, 'script.json');
  writeShim(bin, 'claude', fakeClaudeScript);
  writeFileSync(scriptFile, JSON.stringify(script));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'config'), FAKE_CLAUDE: scriptFile };
  if (clock) env.UAT_CLOCK = clock.file;
  // No real key or token reaches a test: one that needs them sets its own.
  for (const key of ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN', 'UAT_GH_TOKEN']) delete env[key];
  // Quota thresholds no scripted reading reaches, unless a test sets its own.
  Object.assign(env, { UAT_MAX_FIVE_HOUR: '90', UAT_MAX_WEEKLY: '80' });
  const calls = () => jsonLinesOf(join(dir, 'calls.jsonl'));
  const isLiveness = (call) => call.prompt.startsWith('# UAT liveness check');
  return {
    env: withBin(env, bin),
    calls,
    liveness: () => calls().filter(isLiveness),
    sessions: () => calls().filter((call) => call.args.includes('stream-json') && !isLiveness(call)),
    judgements: () => calls().filter((call) => !call.args.includes('stream-json')),
    // The turns with `waitFor` that the fake has taken and begun to wait in,
    // `{ at, waitFor }` each, in order: a session counts in sessions() as soon
    // as its call is logged, before it takes its turn.
    waits: () => jsonLinesOf(join(dir, 'waits.jsonl')),
    // The processes the sessions started with a Bash call's `start` and left
    // running, `{ pid, args }` each, in order.
    startedFile: join(dir, 'started.jsonl'),
    started: () => jsonLinesOf(join(dir, 'started.jsonl')),
  };
}

// A fake gh on PATH, in `root`, over the environment `base`: it prints
// `issues`, or fails as gh does when it is not logged in when `issues` is
// null, and records its calls.
export function fakeGh(root, issues, base = process.env) {
  const dir = join(root, 'fake-gh');
  const bin = join(dir, 'bin');
  writeShim(bin, 'gh', fakeGhScript);
  const callsFile = join(dir, 'calls.jsonl');
  const env = { ...base, FAKE_GH_CALLS: callsFile };
  for (const key of ['UAT_TARGET', 'UAT_SOURCE', 'FAKE_GH_ISSUES']) delete env[key];
  if (issues !== null) {
    const issuesFile = join(dir, 'issues.json');
    writeFileSync(issuesFile, JSON.stringify(issues));
    env.FAKE_GH_ISSUES = issuesFile;
  }
  return { env: withBin(env, bin), calls: () => jsonLinesOf(callsFile) };
}

// A throwaway UAT case that starts from the source repo's `uat/start` tag.
export const caseFile = (id, extra = {}) => ({
  id,
  title: id,
  group: 'g',
  from: { ref: 'uat/start' },
  command: `/${id}`,
  shell: [],
  answers: [],
  turns: [],
  assertions: [],
  ...extra,
});

// A throwaway kit checkout: a git repo holding a copy of the /uat scripts, so
// a test can leave it with uncommitted changes. Pass its `script` to makeRun.
export function makeKit(t) {
  const dir = join(tempDir(t), 'kit');
  cpSync(join(skillDir, 'scripts'), join(dir, '.claude', 'skills', 'uat', 'scripts'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'kit');
  return { dir, script: join(dir, '.claude', 'skills', 'uat', 'scripts', 'run.mjs'), commit: git(dir, 'rev-parse', 'HEAD') };
}

// A throwaway kit the UAT queue can run: a git repo holding the /uat scripts,
// the rules the UAT driver reads, the plugin manifest the liveness check reads
// and the given UAT case files, its main pushed to a bare `origin`. Beside it,
// a source repo and an empty UAT_TARGET.
export function makeQueueKit(t, cases) {
  const root = tempDir(t);
  const dir = join(root, 'kit');
  const uat = join(dir, '.claude', 'skills', 'uat');
  cpSync(join(skillDir, 'scripts'), join(uat, 'scripts'), { recursive: true });
  for (const name of ['ANSWERING.md', 'GRADING.md']) cpSync(join(skillDir, name), join(uat, name));
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), json({ name: 'kit-under-test' }));
  const casesDir = join(uat, 'cases');
  mkdirSync(casesDir);
  for (const c of cases) writeFileSync(join(casesDir, `${c.id}.json`), json(c));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'kit');
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '-q', 'origin', 'main');
  const { source } = makeSource(root);
  const target = join(root, 'target');
  mkdirSync(target);
  return {
    root,
    dir,
    origin,
    source,
    target,
    script: join(uat, 'scripts', 'run.mjs'),
    originMain: () => git(origin, 'rev-parse', 'main'),
  };
}

// A throwaway source repo in `root`: main with a tag, a branch forked from it,
// a commit on main after the fork, a remote-tracking ref, and uncommitted work.
export function makeSource(root) {
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  writeFileSync(join(source, 'README.md'), 'hello\n');
  writeFileSync(join(source, '.gitignore'), '.aw/\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'first');
  git(source, 'tag', 'uat/start');
  const startCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'switch', '-q', '-c', 'feature/x');
  writeFileSync(join(source, 'feature.txt'), 'feature\n');
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'on the branch');
  const branchCommit = git(source, 'rev-parse', 'HEAD');
  git(source, 'update-ref', 'refs/remotes/origin/main', branchCommit);
  git(source, 'switch', '-q', 'main');
  writeFileSync(join(source, 'wip.txt'), 'not committed\n');
  return { source, startCommit, branchCommit };
}

// With `at`, the run is on a fixed clock that reads `at` until the test
// moves it, from its init on: `clock` is that clock, and null without `at`.
// `limit` is the longest each run.mjs call may take, PROCESS_LIMIT_MS unless
// a test that forces a hang sets a shorter one.
export function makeRun(t, cases, { allCases = false, script = runScript, fixtures = {}, at, limit } = {}) {
  const root = tempDir(t);
  const { source, startCommit, branchCommit } = makeSource(root);

  // The cases folder's parent stands for the /uat skill: `copy` reads its
  // fixtures from there.
  const casesDir = join(root, 'cases');
  mkdirSync(casesDir);
  for (const c of cases) writeFileSync(join(casesDir, `${c.id}.json`), json(c));
  const writeFixture = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(fixtures)) writeFixture(path, text);

  const runDir = join(root, 'run');
  const base = { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'config') };
  const clock = at === undefined ? null : injectedClock({ root }, base, at);
  const env = clock ? clock.env : base;
  const runCli = (...args) => {
    const result = runBounded(process.execPath, [script, ...args], { env, limit });
    let output = null;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      // Left null: the test asserts on status and stdout instead.
    }
    return { status: result.status, output, stdout: result.stdout, stderr: result.stderr };
  };
  const cli = (command, ...args) => runCli(command, '--run', runDir, ...args);
  // `due` reads the cases folder and its ledger, and no run folder.
  const due = (...args) => runCli('due', '--cases-dir', casesDir, ...args);
  // So does `status`, which prints Markdown.
  const status = (...args) => runCli('status', '--cases-dir', casesDir, ...args);
  const selection = allCases ? [] : ['--cases', cases.map((c) => c.id).join(',')];
  const init = cli('init', '--source', source, '--cases-dir', casesDir, ...selection);
  if (init.status !== 0) throw new Error(`init failed: ${init.stdout}${init.stderr}`);

  return {
    root,
    runDir,
    source,
    casesDir,
    clock,
    init: init.output,
    startCommit,
    branchCommit,
    cli,
    due,
    status,
    state: () => JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8')),
    // The UAT ledger sits beside the cases folder, as it sits beside /uat's.
    ledgerFile: join(root, 'ledger.json'),
    ledger: () => JSON.parse(readFileSync(join(root, 'ledger.json'), 'utf8')),
    writeFixture,
    readCase: (id) => JSON.parse(readFileSync(join(casesDir, `${id}.json`), 'utf8')),
    writeCase: (c) => writeFileSync(join(casesDir, `${c.id}.json`), json(c)),
    sourceState: () => ({
      status: git(source, 'status', '--porcelain'),
      head: git(source, 'rev-parse', 'HEAD'),
      refs: git(source, 'for-each-ref', '--format=%(refname) %(objectname)'),
    }),
  };
}
