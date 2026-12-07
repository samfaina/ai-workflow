// The UAT board, driven through its HTTP API: each test starts `run.mjs board`
// on a free port, over throwaway UAT case files and fixture runs, and calls
// its endpoints with fetch. A fake `gh` on PATH stands for GitHub.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { USER_VARIABLES } from '../.claude/skills/uat/scripts/user-environment.mjs';
import {
  caseFile,
  fakeClaude,
  fakeGh,
  fakeUserEnvironment,
  FIXED_TIME,
  fixedTimePlus,
  git,
  injectedClock,
  jsonLinesOf,
  killTree,
  makeQueueKit,
  makeRun,
  runBounded,
  runScript,
  startBounded,
  tempDir,
  timesIn,
  until,
} from './uat-fixtures.mjs';

// The UAT_TARGET of the kit each test's board serves, by test, as kitBoard
// sets it: the queue and the runs the board starts write their logs there.
const targetOf = new WeakMap();

// The body of a test whose board starts a queue or a run, as `body`, whose
// failure shows the log of each one, read before the test's temp folders go:
// a queue or a run is a detached process, so its log is all that says why it
// failed.
function showingChildLogs(body) {
  return async (t) => {
    try {
      await body(t);
    } catch (error) {
      throw withChildLogs(error, targetOf.get(t));
    }
  };
}

// The most of a log a failure shows: its end, where a process says why it
// stopped.
const LOG_TAIL = 16 * 1024;

// `error`, with the logs in `target` added to its stack, which the test
// reporter prints: queue.log there, then each run folder's run.log. A log
// that cannot be read says so in its place, and never hides `error`.
function withChildLogs(error, target) {
  let shown;
  try {
    if (target === undefined || !existsSync(target)) return error;
    const logs = [join(target, 'queue.log')]
      .concat(readdirSync(target, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(target, entry.name, 'run.log')))
      .filter((file) => existsSync(file));
    if (logs.length === 0) return error;
    shown = logs.map((file) => `--- ${file} ---\n${logTail(file)}`).join('\n');
  } catch (unread) {
    shown = `(the logs in ${target} could not be listed: ${unread.message})`;
  }
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.stack = `${failure.stack}\n\nThe logs of the queue and the runs the board started:\n${shown}`;
  return failure;
}

// The end of the log `file`, at most LOG_TAIL characters, or why it could
// not be read.
function logTail(file) {
  try {
    const text = readFileSync(file, 'utf8');
    if (text === '') return '(empty)';
    return text.length > LOG_TAIL ? `[the last ${LOG_TAIL} characters]\n${text.slice(-LOG_TAIL)}` : text;
  } catch (unread) {
    return `(could not be read: ${unread.message})`;
  }
}

// Makes the folder that holds the cases a git repo, as the kit is, with one
// commit, so the board can read its release tags.
function commitKit(run) {
  if (!existsSync(join(run.root, '.git'))) git(run.root, 'init', '-q', '-b', 'main');
  git(run.root, 'commit', '-q', '--allow-empty', '-m', 'kit');
}

// The longest a test waits for the board: to print its address, to answer a
// request, or to exit once stopped. A board that hangs fails its test instead
// of holding the suite until CI gives up.
const BOARD_WAIT = 60_000;

// Settles as `promise` does, or rejects once `BOARD_WAIT` has passed, naming
// `what` it waited for.
function withinBoardWait(promise, what) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${BOARD_WAIT} ms waiting for ${what}`)), BOARD_WAIT);
  });
  return Promise.race([promise, timedOut]).finally(() => clearTimeout(timer));
}

// Starts the board and resolves once it prints its address, with what it
// printed. The board is stopped, with all it started, when the test ends, or
// once it has run for the limit on a process a test starts, whichever comes
// first.
const startBoard = (t, env, ...args) => startBoardFrom(t, runScript, env, ...args);

// The same, with the board of the run.mjs `script`, such as a kit's.
function startBoardFrom(t, script, env, ...args) {
  const { child, exited } = startBounded(process.execPath, [script, 'board', ...args], { env });
  t.after(() => killTree(child));
  let stdout = '';
  const listening = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      try {
        resolve({ output: JSON.parse(stdout), child });
      } catch {
        // Not the whole object yet.
      }
    });
    exited.then(({ status, stderr }) => reject(new Error(`board exited ${status}: ${stdout}${stderr}`)), reject);
  });
  return withinBoardWait(listening, 'the board to print its address');
}

// Records grades for the step under way, after its check.
function record(run, grades) {
  run.cli('check');
  const file = join(run.root, `grades-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(grades));
  const recorded = run.cli('record', '--grades', file);
  assert.equal(recorded.status, 0, recorded.stdout);
}

// Another run folder beside the run makeRun created, over the same source and
// cases, with `run.mjs` called as `cli` calls it.
function anotherRun(run, name, ...cases) {
  const runDir = join(run.root, name);
  const cli = (command, ...args) => runBounded(process.execPath, [runScript, command, '--run', runDir, ...args]);
  const init = cli('init', '--source', run.source, '--cases-dir', run.casesDir, '--cases', cases.join(','));
  assert.equal(init.status, 0, init.stdout + init.stderr);
  return { runDir, cli };
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(BOARD_WAIT) });
  return { status: response.status, type: response.headers.get('content-type'), body: await response.json() };
}

test('the board listens on the loopback address only, prints its address, and serves the state with no run folder and no ledger entry', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const target = tempDir(t);

  const { output } = await startBoard(t, { ...gh.env, UAT_TARGET: target }, '--cases-dir', run.casesDir);

  assert.equal(output.status, 'listening');
  const url = new URL(output.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(Number(url.port) > 0);
  const state = await getJson(new URL('/api/state', url));
  assert.equal(state.status, 200);
  assert.match(state.type, /^application\/json/);
  assert.equal(state.body.gate, 'closed');
  assert.deepEqual(state.body.due, [{ case: 'a', reason: 'new' }, { case: 'b', reason: 'new' }]);
  assert.deepEqual(state.body.batches.map((batch) => batch.cases), [['a', 'b']]);
  assert.deepEqual(state.body.passed, []);
  assert.deepEqual(state.body.runs, []);
});

const fail = { verdict: 'Fail', line: 'two proven defects', judge: [], findings: [] };

test('the state holds each run under way in UAT_TARGET, case by case, and the last run of a case that did not pass', async (t) => {
  const assertions = [{ name: 'readme', file: 'README.md' }, { name: 'notes', file: 'notes.md' }];
  const run = makeRun(t, [caseFile('a', { order: 1, assertions }), caseFile('b', { order: 2 }), caseFile('c', { order: 3 })]);
  run.cli('next');
  record(run, fail);
  run.cli('next');
  run.cli('report', '--issue', '126');
  // A finished run is not under way, and a folder with no state.json is no run.
  const finished = anotherRun(run, 'finished', 'c');
  finished.cli('skip', '--reason', 'not today');
  commitKit(run);
  const gh = fakeGh(run.root, []);

  const { output } = await startBoard(t, { ...gh.env, UAT_TARGET: run.root }, '--cases-dir', run.casesDir);
  const { body } = await getJson(new URL('/api/state', output.url));

  assert.deepEqual(body.runs, [
    {
      run: 'run',
      folder: run.runDir,
      createdAt: run.state().createdAt,
      cases: 3,
      current: { case: 'b', started: true },
      verdicts: [{ case: 'a', verdict: 'Fail', line: 'two proven defects', assertions: { passed: 1, failed: 1 } }],
      left: ['c'],
      // A run started by hand keeps no launch record, nor any pause.
      by: null,
      ref: null,
      alive: false,
      waiting: null,
      stopped: null,
    },
  ]);
  assert.equal(body.queue, null);
  assert.deepEqual(body.batches.map((batch) => batch.due), [
    [{ case: 'a', reason: 'not-passed', lastRun: { date: run.state().createdAt, issue: 126 } }],
    [{ case: 'b', reason: 'new' }],
    [{ case: 'c', reason: 'new' }],
  ]);
});

test('a run folder the board cannot read, or a result caught mid-write, leaves the rest of the state served', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 })]);
  run.cli('next');
  record(run, fail);
  writeFileSync(join(run.runDir, 'results', 'a.json'), '{"case": "a", "verd');
  mkdirSync(join(run.root, 'odd'));
  writeFileSync(join(run.root, 'odd', 'state.json'), '{}');
  mkdirSync(join(run.root, 'torn'));
  writeFileSync(join(run.root, 'torn', 'state.json'), '{"cases": [');
  commitKit(run);
  const gh = fakeGh(run.root, []);

  const { output } = await startBoard(t, { ...gh.env, UAT_TARGET: run.root }, '--cases-dir', run.casesDir);
  const { status, body } = await getJson(new URL('/api/state', output.url));

  assert.equal(status, 200, body.message);
  assert.deepEqual(body.runs.map(({ run: name, verdicts, current, left }) => ({ name, verdicts, current, left })), [
    { name: 'run', verdicts: [{ case: 'a', verdict: 'Fail', line: 'two proven defects' }], current: { case: 'b', started: false }, left: [] },
  ]);
});

test('each batch names its oldest open "UAT batch N" issue, as gh lists them at most once a minute, whether it needs UAT_GH_TOKEN, and its /uat line', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3, shell: ['gh issue list --repo owner/scratch'] })]);
  commitKit(run);
  const gh = fakeGh(run.root, [
    { number: 9, title: 'UAT batch 9, a duplicate', body: 'Runs:\n\n--cases b,c\n' },
    { number: 7, title: 'UAT batch 7', body: 'Runs:\n\n`b`\n' },
    { number: 8, title: 'Something else', body: '`a`\n' },
  ]);

  const { output } = await startBoard(t, { ...gh.env, UAT_SOURCE: join(run.root, 'my clone') }, '--cases-dir', run.casesDir);
  const { body } = await getJson(new URL('/api/state', output.url));
  await getJson(new URL('/api/state', output.url));

  assert.deepEqual(
    body.batches.map(({ cases, tracking, needsToken, uat }) => ({ cases, tracking, needsToken, uat })),
    [
      { cases: ['a'], tracking: [], needsToken: false, uat: `/uat "${join(run.root, 'my clone')}" --cases a` },
      { cases: ['b'], tracking: [7], needsToken: false, uat: `/uat "${join(run.root, 'my clone')}" --cases b` },
      { cases: ['c'], tracking: [], needsToken: true, uat: `/uat "${join(run.root, 'my clone')}" --cases c` },
    ],
  );
  assert.equal(body.issuesError, undefined);
  // gh runs in the kit checkout as git names it, which can spell the same
  // folder another way than the temp dir does, such as a Windows 8.3 short
  // name, so the folders compare as the file system resolves them.
  const calls = gh.calls().map(({ args, cwd }) => ({ args, cwd: realpathSync.native(cwd) }));
  assert.deepEqual(calls, [{ args: ['issue', 'list', '--state', 'open', '--limit', '1000', '--json', 'number,title,body'], cwd: realpathSync.native(run.root) }]);
});

test('the board serves its page, and the page calls nothing but the board\'s endpoints', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);

  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir);
  const response = await fetch(output.url, { signal: AbortSignal.timeout(BOARD_WAIT) });
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.match(html, /<title>UAT board<\/title>/);
  // Nothing loads or calls another origin: no URL with a scheme, no external
  // script, style or frame, and no channel but fetch.
  assert.doesNotMatch(html, /\b[a-z][a-z+.-]*:\/\//i);
  assert.doesNotMatch(html, /<(script|link|img|iframe)\b[^>]*\b(src|href)=/i);
  assert.doesNotMatch(html, /XMLHttpRequest|WebSocket|EventSource|sendBeacon|import\(|<form\b|\baction=/);
  // One fetch, which takes its path from the page's fixed table of endpoints.
  const calls = [...html.matchAll(/\bfetch\(([^,)]*)/g)].map(([, argument]) => argument.trim());
  assert.deepEqual(calls, ['path'], 'the page calls fetch in one place');
  const table = html.match(/const API = \{([^}]*)\}/)?.[1];
  assert.ok(table, 'the page names its endpoints in one table');
  assert.match(html, /function call\(name\b/, 'and calls each one by its name in that table');
  const paths = [...table.matchAll(/'([^']*)'/g)].map(([, path]) => path);
  assert.deepEqual(paths, ['/api/state', '/api/start', '/api/queue', '/api/stop', '/api/retry', '/api/log', '/api/review', '/api/close']);
  for (const path of paths) {
    const endpoint = await request(new URL(path, output.url));
    assert.notEqual(endpoint.body.message, `no ${path} on the board`, `${path} is one of the board's endpoints`);
  }
  // And no path to anywhere else.
  const elsewhere = [...html.matchAll(/['"`](\/[^'"`\s]*)['"`]/g)].map(([, path]) => path).filter((path) => !paths.includes(path));
  assert.deepEqual(elsewhere, []);
});

// A raw request, to set what fetch will not let a test set, such as Host and Origin.
function request(url, { method = 'GET', headers = {}, body } = {}) {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    const sent = http.request({ hostname, port, path: pathname, method, headers, signal: AbortSignal.timeout(BOARD_WAIT) }, (response) => {
      let text = '';
      response.on('data', (chunk) => {
        text += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

test('the board answers only to its loopback address, takes a POST only as JSON from its own page, and names what it refuses', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const target = tempDir(t);
  const { output } = await startBoard(t, { ...gh.env, UAT_TARGET: target }, '--cases-dir', run.casesDir);
  const state = new URL('/api/state', output.url);
  const start = new URL('/api/start', output.url);
  const json = { 'content-type': 'application/json' };
  const body = JSON.stringify({ cases: 'a' });

  const posted = await request(state, { method: 'POST', headers: json, body: '{}' });
  const unknown = await request(new URL('/api/nothing', output.url));
  const rebound = await request(state, { headers: { host: `uat.example:${state.port}` } });
  // A form on another site can post text but not JSON, and a script there sends its Origin.
  const form = await request(start, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
  const elsewhere = await request(start, { method: 'POST', headers: { ...json, origin: 'http://uat.example' }, body });
  const notJson = await request(start, { method: 'POST', headers: json, body: 'cases=a' });

  assert.deepEqual([posted.status, posted.body.message], [405, 'the board takes no POST /api/state: only GET']);
  assert.deepEqual([unknown.status, unknown.body.message], [404, 'no /api/nothing on the board']);
  assert.deepEqual([rebound.status, rebound.body.message], [403, 'the board answers only on the loopback address']);
  assert.deepEqual([form.status, form.body.message], [415, 'the board takes a POST only as application/json']);
  assert.deepEqual([elsewhere.status, elsewhere.body.message], [403, 'the board takes a POST only from its own page, not from http://uat.example']);
  assert.deepEqual([notJson.status, notJson.body.message], [400, 'the body is not JSON']);
  assert.deepEqual(readdirSync(target), [], 'nothing started');
});

test('board takes a port, and refuses one that is not a number', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  // A port that was free a moment ago.
  const free = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir, '--port', String(free));
  const refused = runBounded(process.execPath, [runScript, 'board', '--port', 'eighty'], { env: gh.env });

  assert.equal(output.url, `http://127.0.0.1:${free}/`);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /board --port takes a port number, or 0 for a free one, not eighty/);
});

test('when gh cannot list the issues, the board still serves the state, with no tracking issue looked up and why', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, null);

  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir);
  const { status, body } = await getJson(new URL('/api/state', output.url));

  assert.equal(status, 200);
  assert.deepEqual(body.batches.map((batch) => [batch.tracking, batch.uat]), [[null, '/uat <clone> --cases a']]);
  assert.match(body.issuesError, /gh auth login/);
});

test('the state names each setting a real run reads as set or not, never a threshold\'s value, and why the board refuses a start for them', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const target = tempDir(t);
  const clone = join(run.root, 'my clone');
  const env = { ...gh.env, UAT_SOURCE: clone, UAT_TARGET: target, UAT_MAX_FIVE_HOUR: '87.25' };
  delete env.UAT_MAX_WEEKLY;
  delete env.UAT_GH_TOKEN;

  const { output } = await startBoard(t, env, '--cases-dir', run.casesDir);
  const { settings } = (await getJson(new URL('/api/state', output.url))).body;

  assert.deepEqual(settings.set, { UAT_SOURCE: true, UAT_TARGET: true, UAT_GH_TOKEN: false, UAT_MAX_FIVE_HOUR: true, UAT_MAX_WEEKLY: false });
  assert.equal(settings.source, clone);
  assert.ok(sameFolder(settings.target, target));
  assert.match(settings.refusal, /UAT_MAX_WEEKLY/);
  assert.ok(!JSON.stringify(settings).includes('87.25'), 'no threshold\'s value');
});

test('each batch\'s auto line names the run folder the board would make for it under UAT_TARGET, the next free one, and the clone in UAT_SOURCE', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const target = tempDir(t);
  const clone = join(run.root, 'my clone');

  const { output } = await startBoard(t, { ...gh.env, UAT_SOURCE: clone, UAT_TARGET: target }, '--cases-dir', run.casesDir);
  const lineOf = async () => (await getJson(new URL('/api/state', output.url))).body.batches[0].line;
  const line = await lineOf();

  const folder = line.match(/ auto --run ("[^"]+"|\S+) --source /)?.[1].replaceAll('"', '');
  assert.ok(folder, line);
  assert.ok(sameFolder(dirname(folder), target), 'a run folder under UAT_TARGET');
  assert.match(basename(folder), /^\d{8}-a$/);
  assert.ok(line.endsWith(` --source "${clone}" --cases a`), line);
  mkdirSync(folder);
  assert.ok((await lineOf()).includes(`${folder}-2`), 'once that folder exists, the next one');
});

test('with no setting, the state says the board refuses a start for UAT_TARGET, and the auto line keeps a placeholder for each', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const env = { ...gh.env };
  for (const name of USER_VARIABLES) delete env[name];

  const { output } = await startBoard(t, env, '--cases-dir', run.casesDir);
  const { body } = await getJson(new URL('/api/state', output.url));

  assert.deepEqual(Object.values(body.settings.set), USER_VARIABLES.map(() => false));
  assert.deepEqual([body.settings.source, body.settings.target], [null, null]);
  assert.match(body.settings.refusal, /UAT_TARGET/);
  assert.match(body.batches[0].line, /^node \.claude\/skills\/uat\/scripts\/run\.mjs auto --run <UAT_TARGET>\/\d{8}-a --source <clone> --cases a$/);
});

// The runs the board starts: a board served from a throwaway kit whose main is
// pushed to a bare origin, as the UAT queue's tests use, with the fake claude
// replaying `script` and the fake gh on PATH.

const pass = { verdict: 'Pass', line: 'The skill did what the case asked.', judge: [], findings: [] };
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const sameFolder = (a, b) => realpathSync.native(a) === realpathSync.native(b);
const valueOf = (call, flag) => call.args[call.args.indexOf(flag) + 1];

// The kit, its fakes and the board it serves. `script` gives the fake
// claude's script from `held`, a file no one writes until the test does, for
// a turn to wait for. With `at`, the board, the runs it starts and the fakes
// read a fixed clock that reads `at` until the test moves it: a wait for the
// five-hour window then lasts until the test asks for a stop. `env` adds to
// the board's environment, which the runs it starts inherit. With
// `userEnvironment`, the board is one started before the UAT variables were
// set: its own environment holds none, and the fake user environment holds
// its clone, its UAT_TARGET and these variables.
async function kitBoard(t, cases, script, { at, issues = [], env = {}, userEnvironment } = {}) {
  // The kit's temp folder goes last, once each run left alive when a test
  // fails is killed: the hooks of a test run in the order they were added, so
  // the folder's own would go first, with the launch records that name the
  // runs, and a run left alive on Windows holds the board's output open, so
  // the test file never exits.
  const removals = [];
  const kit = makeQueueKit({ after: (removal) => removals.push(removal) }, cases);
  targetOf.set(t, kit.target);
  let board;
  t.after(async () => {
    try {
      if (board) await stopBoard(board, () => killTree(board));
      killRuns(kit.target);
    } finally {
      for (const removal of removals) await removeWhenFree(removal);
    }
  });
  const held = join(kit.root, 'held');
  const clock = at === undefined ? null : injectedClock(kit, {}, at);
  const claude = fakeClaude({ ...kit, clock }, script(held));
  const boardEnv = { ...kitEnv(kit, claude, issues), ...env };
  if (userEnvironment) {
    const variables = { UAT_SOURCE: kit.source, UAT_TARGET: kit.target, ...userEnvironment };
    for (const name of USER_VARIABLES) delete boardEnv[name];
    Object.assign(boardEnv, fakeUserEnvironment(kit.root, variables));
  }
  const { output, child } = await startBoardFrom(t, kit.script, boardEnv);
  board = child;
  return { kit, claude, held, url: output.url, board, ghCalls: () => jsonLinesOf(join(kit.root, 'fake-gh', 'calls.jsonl')) };
}

// Runs `removal`, a temp folder's, and runs it again while Windows still holds
// the folder for a process that is ending there, such as a queue just
// stopped, for up to ten tries.
async function removeWhenFree(removal) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      removal();
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || attempt === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

// The environment of a kit's board: its fakes, the open `issues` the fake gh
// lists, its clone, its UAT_TARGET, and who commits there.
const kitEnv = (kit, claude, issues = []) => ({ ...fakeGh(kit.root, issues, claude.env).env, ...COMMITTER, UAT_SOURCE: kit.source, UAT_TARGET: kit.target });
const COMMITTER = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

// A POST of `body` as JSON to the board's `path`.
async function post(url, path, body = {}) {
  const response = await fetch(new URL(path, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(BOARD_WAIT) });
  return { status: response.status, body: await response.json() };
}

const stateOf = async (url) => (await getJson(new URL('/api/state', url))).body;

// The run the state shows waiting for the five-hour window, once one is.
async function waitingRun(url) {
  let waiting;
  await until(async () => {
    [waiting] = (await stateOf(url)).runs.filter((run) => run.waiting !== null);
    return waiting !== undefined;
  }, 'the wait for the five-hour window');
  return waiting;
}

// Resolves with the launch record of the run in `folder` once its process has
// ended and the record says how.
async function ended(folder) {
  const file = join(folder, 'launch.json');
  await until(() => existsSync(file) && readJson(file).endedAt !== undefined, `the end of the run in ${folder}`);
  return readJson(file);
}

// Kills the process of each run, and of the queue, still alive in `target`.
function killRuns(target) {
  if (!existsSync(target)) return;
  const records = readdirSync(target, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(target, entry.name, 'launch.json'))
    .concat(join(target, 'queue.json'))
    .filter((file) => existsSync(file));
  for (const file of records) {
    const { pid, endedAt } = readJson(file);
    if (endedAt !== undefined || !Number.isInteger(pid)) continue;
    if (process.platform === 'win32') runBounded('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', limit: 30_000 });
    else {
      // The group a detached process leads, or else the process alone.
      for (const each of [-pid, pid]) {
        try {
          process.kill(each, 'SIGKILL');
          break;
        } catch {
          // Not a group, or already gone.
        }
      }
    }
  }
}

// Stops the board and resolves once it has exited, or at once if it already
// had, as its exit event would then never come. `kill` stops it: by default
// the board alone, as a user who closes it would, for a test that checks what
// outlives it; the test's end stops it with all it started.
function stopBoard(board, kill = () => board.kill()) {
  if (board.exitCode !== null || board.signalCode !== null) return Promise.resolve();
  const exited = new Promise((resolve) => board.once('exit', resolve));
  kill();
  return withinBoardWait(exited, 'the board to exit once stopped');
}

test('a start launches one batch at main, as a detached unattended run in the queue\'s worktree with its log, and the run outlives the board', showingChildLogs(async (t) => {
  const { kit, claude, url, board, held } = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })], (hold) => ({
    turns: [{ text: 'Done a.', waitFor: hold }, { text: 'Done b.' }],
    judgements: [{ grade: pass }, { grade: pass }],
  }));

  const started = await post(url, '/api/start', { cases: 'a,b' });

  assert.equal(started.status, 200, JSON.stringify(started.body));
  const { status, run, folder, ref, commit } = started.body;
  assert.deepEqual({ status, ref, commit }, { status: 'started', ref: 'main', commit: kit.originMain() });
  assert.ok(sameFolder(dirname(folder), kit.target), 'a run folder of its own under UAT_TARGET');
  assert.match(run, /^\d{8}-a$/);
  // Its call logged is enough: the run is alive at main and outlives the board
  // whether or not its turn has begun its wait, and a `held` written before
  // the turn is taken only ends the turn at once.
  await until(() => claude.sessions().length === 1, 'the case session of a');
  const [underWay] = (await stateOf(url)).runs;
  assert.deepEqual({ run: underWay.run, by: underWay.by, ref: underWay.ref, alive: underWay.alive }, { run, by: 'board', ref: 'main', alive: true });

  await stopBoard(board);
  writeFileSync(held, '');
  const launched = await ended(folder);

  assert.deepEqual({ by: launched.by, ref: launched.ref, commit: launched.commit, exit: launched.exit }, { by: 'board', ref: 'main', commit: kit.originMain(), exit: 0 });
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/b']);
  const worktree = join(kit.target, 'worktree');
  for (const call of claude.sessions()) assert.ok(sameFolder(valueOf(call, '--plugin-dir'), worktree), 'the kit under test is the queue\'s worktree');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), kit.originMain());
  assert.deepEqual(Object.values(readJson(join(folder, 'state.json')).results).map((result) => result.verdict), ['Pass', 'Pass']);
  assert.ok(existsSync(join(folder, 'summary.md')), 'the run finished with its report');
  assert.match(readFileSync(join(folder, 'run.log'), 'utf8'), /"status": "done"/);
}));

// What the user environment holds beside the clone and UAT_TARGET, for a
// board started before they were set: values no answer or log may hold.
const FROM_THE_USER_ENVIRONMENT = { UAT_MAX_FIVE_HOUR: '87.25', UAT_MAX_WEEKLY: '76.75', UAT_GH_TOKEN: 'token-from-the-user-environment' };

// Fails when any of `texts` holds a value of FROM_THE_USER_ENVIRONMENT.
function assertHoldsNoUserValue(texts) {
  for (const [name, value] of Object.entries(FROM_THE_USER_ENVIRONMENT)) {
    for (const text of texts) assert.ok(!text.includes(value), `${name}'s value in ${text.slice(0, 200)}`);
  }
}

// The thresholds and the token the case session of `call` started with.
const userValuesOf = (call) => ({ UAT_MAX_FIVE_HOUR: call.env.UAT_MAX_FIVE_HOUR, UAT_MAX_WEEKLY: call.env.UAT_MAX_WEEKLY, UAT_GH_TOKEN: call.env.GH_TOKEN });

test('a board started before the UAT variables were set reads them from the user environment, starts a batch, and the run gets them, though no answer or log holds them', showingChildLogs(async (t) => {
  const { claude, url } = await kitBoard(t, [caseFile('a', { order: 1 })], () => ({ turns: [{ text: 'Done a.' }], judgements: [{ grade: pass }] }), {
    userEnvironment: FROM_THE_USER_ENVIRONMENT,
  });

  const started = await post(url, '/api/start', { cases: 'a' });

  assert.equal(started.status, 200, JSON.stringify(started.body));
  const launched = await ended(started.body.folder);
  const runLog = readFileSync(join(started.body.folder, 'run.log'), 'utf8');
  assert.equal(launched.exit, 0, runLog);
  assert.deepEqual(claude.sessions().map(userValuesOf), [FROM_THE_USER_ENVIRONMENT]);
  assertHoldsNoUserValue([JSON.stringify(started.body), JSON.stringify(await stateOf(url)), runLog]);
}));

test('a board started before the UAT variables were set reads them from the user environment, starts the queue, and its runs get them, though no answer or log holds them', showingChildLogs(async (t) => {
  const { kit, claude, url } = await kitBoard(t, [caseFile('a', { order: 1 })], () => ({ turns: [{ text: 'Done a.' }], judgements: [{ grade: pass }] }), {
    userEnvironment: FROM_THE_USER_ENVIRONMENT,
  });

  const started = await post(url, '/api/queue');

  assert.equal(started.status, 200, JSON.stringify(started.body));
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
  const queueLog = readFileSync(join(kit.target, 'queue.log'), 'utf8');
  assert.match(queueLog, /"status": "done"/);
  assert.deepEqual(claude.sessions().map(userValuesOf), [FROM_THE_USER_ENVIRONMENT]);
  const [folder] = readdirSync(kit.target).filter((name) => /^\d{8}-a$/.test(name));
  assertHoldsNoUserValue([JSON.stringify(started.body), JSON.stringify(await stateOf(url)), queueLog, readFileSync(join(kit.target, folder, 'run.log'), 'utf8')]);
}));

test('a start at another ref runs the batch in the worktree brought to that ref, the state shows its ref, and a ref origin lacks is refused', showingChildLogs(async (t) => {
  const { kit, claude, url, held } = await kitBoard(t, [caseFile('a', { order: 1 })], (hold) => ({
    turns: [{ text: 'Done a.', waitFor: hold }],
    judgements: [{ grade: pass }],
  }));
  // A ticket's branch, pushed before it merges, with its own version of the case.
  git(kit.dir, 'switch', '-q', '-c', 'ticket');
  writeFileSync(join(kit.dir, '.claude', 'skills', 'uat', 'cases', 'a.json'), JSON.stringify(caseFile('a', { order: 1, command: '/a-on-the-ticket' })));
  git(kit.dir, 'commit', '-q', '-am', 'a case on the ticket');
  git(kit.dir, 'push', '-q', 'origin', 'ticket');
  const ticket = git(kit.dir, 'rev-parse', 'HEAD');

  const missing = await post(url, '/api/start', { cases: 'a', ref: 'nowhere' });
  const unknownCase = await post(url, '/api/start', { cases: 'a,zz', ref: 'ticket' });
  const optionLike = await post(url, '/api/start', { cases: 'a', ref: '--upload-pack=evil' });

  assert.equal(missing.status, 409, JSON.stringify(missing.body));
  assert.match(missing.body.message, /origin has no ref nowhere, so no run started/);
  assert.equal(unknownCase.status, 409, JSON.stringify(unknownCase.body));
  assert.match(unknownCase.body.message, /no case zz at ticket/);
  assert.equal(optionLike.status, 400, JSON.stringify(optionLike.body));
  assert.deepEqual(readdirSync(kit.target).filter((name) => /^\d{8}-/.test(name)), [], 'no run folder for a refused start');

  const started = await post(url, '/api/start', { cases: 'a', ref: 'ticket' });

  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual([started.body.ref, started.body.commit], ['ticket', ticket]);
  // Its call logged is enough: the state shows the run at ticket and the
  // worktree is at ticket whether or not its turn has begun its wait, and a
  // `held` written before the turn is taken only ends the turn at once.
  await until(() => claude.sessions().length === 1, 'the case session of a');
  assert.deepEqual((await stateOf(url)).runs.map(({ run, ref }) => ({ run, ref })), [{ run: started.body.run, ref: 'ticket' }]);
  assert.equal(git(join(kit.target, 'worktree'), 'rev-parse', 'HEAD'), ticket);
  writeFileSync(held, '');
  const launched = await ended(started.body.folder);

  assert.deepEqual([launched.ref, launched.commit, launched.exit], ['ticket', ticket, 0]);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a-on-the-ticket']);
  // The board serves the log of the run it started, by the name it gave.
  const log = await getJson(new URL(`/api/log?run=${encodeURIComponent(started.body.run)}`, url));
  assert.equal(log.status, 200, JSON.stringify(log.body));
  assert.match(log.body.text, /"status": "done"/);
}));

test('while an unattended run is under way, a start of a batch or of the queue is refused, naming that run, and a stop with no queue under way is refused', showingChildLogs(async (t) => {
  const { kit, claude, url, held } = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 })], (hold) => ({
    turns: [{ text: 'Done a.', waitFor: hold }, { text: 'Done b.' }],
    judgements: [{ grade: pass }, { grade: pass }],
  }));
  const started = await post(url, '/api/start', { cases: 'a' });
  assert.equal(started.status, 200, JSON.stringify(started.body));

  const batch = await post(url, '/api/start', { cases: 'b' });
  const queued = await post(url, '/api/queue');
  const stop = await post(url, '/api/stop');

  for (const refusal of [batch, queued]) {
    assert.equal(refusal.status, 409, JSON.stringify(refusal.body));
    assert.match(refusal.body.message, /another unattended run is under way/);
    assert.ok(refusal.body.message.includes(started.body.folder), `names the run: ${refusal.body.message}`);
    assert.match(refusal.body.message, /started by the board at main/);
  }
  assert.equal(stop.status, 409, JSON.stringify(stop.body));
  assert.match(stop.body.message, /no UAT queue is under way/);
  assert.equal(existsSync(join(kit.target, 'stop-request.json')), false);

  // Its call logged is enough: nothing comes between it and the release, and a
  // `held` written before the turn is taken only ends the turn at once.
  await until(() => claude.sessions().length === 1, 'the case session of a');
  writeFileSync(held, '');
  await ended(started.body.folder);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a'], 'b never started');

  // A review committed on the queue's branch and not pushed is never dropped.
  const worktree = join(kit.target, 'worktree');
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'the review of the run');
  const review = git(worktree, 'rev-parse', 'HEAD');
  const unpushed = await post(url, '/api/start', { cases: 'b' });

  assert.equal(unpushed.status, 409, JSON.stringify(unpushed.body));
  assert.ok(unpushed.body.message.includes(`holds commit ${review}, which origin does not hold`), unpushed.body.message);
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), review);
}));

test('the board starts the UAT queue with no cut-off, the state shows its run waiting for the five-hour window and until when, and a stop ends it after the current case', showingChildLogs(async (t) => {
  // Over the threshold of 90 the fakes set, for an hour of a fixed clock: the
  // run waits before b until the stop below ends the wait.
  const { kit, claude, url, board } = await kitBoard(
    t,
    [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })],
    () => ({
      turns: [{ text: 'Done a.', rateLimit: { five_hour: { utilization: 0.95, resetsIn: 3600 } } }, { text: 'Done b.' }],
      judgements: [{ grade: pass }, { grade: pass }],
    }),
    { at: FIXED_TIME },
  );

  const started = await post(url, '/api/queue');

  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.status, 'started');
  const waiting = await waitingRun(url);
  assert.deepEqual(waiting.waiting, { until: fixedTimePlus(3600), what: 'before case b' }, 'until the window resets, an hour after the fixed time');
  assert.deepEqual({ by: waiting.by, ref: waiting.ref, alive: waiting.alive }, { by: 'queue', ref: 'main', alive: true });
  const { queue } = await stateOf(url);
  assert.equal(queue.stopRequested, false);
  // The queue outlives the board too.
  await stopBoard(board);
  const second = await startBoardFrom(t, kit.script, kitEnv(kit, claude));
  const again = await post(second.output.url, '/api/queue');
  assert.equal(again.status, 409, JSON.stringify(again.body));

  const stop = await post(second.output.url, '/api/stop');

  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  // The stop ends the wait at once, so the queue may end before the state is
  // read: it prints why it stopped to queue.log, then takes the stop request
  // away, then lets go of its hold. While queue.log, read after the state,
  // does not say it stopped, the state shows the queue and the stop request.
  const stopping = await stateOf(second.output.url);
  if (!/"status": "stop-requested"/.test(readFileSync(join(kit.target, 'queue.log'), 'utf8'))) {
    assert.equal(stopping.queue?.stopRequested, true, JSON.stringify(stopping.queue));
  }
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a'], 'b never starts');
  assert.match(readFileSync(join(kit.target, 'queue.log'), 'utf8'), /"status": "stop-requested"/);
  const after = await stateOf(second.output.url);
  assert.equal(after.queue, null);
  assert.deepEqual(after.runs.map(({ run, alive, waiting: wait }) => ({ run, alive, waiting: wait })), [{ run: waiting.run, alive: false, waiting: null }]);
}));

test('a stop asked for as soon as the board started the queue is for that queue, and its own log says so', showingChildLogs(async (t) => {
  const { kit, claude, url } = await kitBoard(t, [caseFile('a', { order: 1 })], () => ({ turns: [{ text: 'Done a.' }], judgements: [{ grade: pass }] }));
  // One left from an earlier queue stops none.
  writeFileSync(join(kit.target, 'stop-request.json'), '{}');

  const started = await post(url, '/api/queue');
  const stop = await post(url, '/api/stop');

  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
  assert.deepEqual(claude.sessions(), [], 'no case starts');
  const log = await getJson(new URL('/api/log?queue=yes', url));
  assert.equal(log.status, 200, JSON.stringify(log.body));
  assert.match(log.body.text, /"status": "stop-requested"/);
}));

test('the board answers that the queue started, with its pid, once queue.json names the queue', showingChildLogs(async (t) => {
  const { kit, claude, url, held } = await kitBoard(t, [caseFile('a', { order: 1 })], (hold) => ({ turns: [{ text: 'Done a.', waitFor: hold }], judgements: [{ grade: pass }] }));

  const started = await post(url, '/api/queue');
  const hold = readJson(join(kit.target, 'queue.json'));

  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.status, 'started');
  assert.equal(hold.pid, started.body.pid);
  // Its call logged is enough: nothing comes between it and the release, and a
  // `held` written before the turn is taken only ends the turn at once.
  await until(() => claude.sessions().length === 1, 'the case session of a');
  writeFileSync(held, '');
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
}));

test('a second start while the board waits for the queue it started is refused, and leaves that queue its hold', showingChildLogs(async (t) => {
  const { kit, claude, url, held } = await kitBoard(t, [caseFile('a', { order: 1 })], (hold) => ({ turns: [{ text: 'Done a.', waitFor: hold }], judgements: [{ grade: pass }] }));

  const answers = await Promise.all([post(url, '/api/queue'), post(url, '/api/queue'), post(url, '/api/start', { cases: 'a' })]);

  const started = answers.filter((answer) => answer.status === 200);
  assert.equal(started.length, 1, JSON.stringify(answers));
  assert.equal(started[0].body.status, 'started');
  for (const answer of answers.filter((each) => each !== started[0])) assert.equal(answer.status, 409, JSON.stringify(answer.body));
  if (started[0].body.pid !== undefined) assert.equal(readJson(join(kit.target, 'queue.json')).pid, started[0].body.pid);
  // Its call logged is enough: nothing comes between it and the release, and a
  // `held` written before the turn is taken only ends the turn at once.
  await until(() => claude.sessions().length === 1, 'the case session of a');
  writeFileSync(held, '');
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a']);
}));

test('when the queue the board starts ends before it holds UAT_TARGET, the board says it did not start, names queue.log, and leaves no hold of its own', showingChildLogs(async (t) => {
  // Loaded into every node process the board starts: the queue's ends at once.
  const root = tempDir(t);
  const ends = join(root, 'queue-ends.mjs');
  writeFileSync(ends, "if (process.argv[2] === 'queue' && /run\\.mjs$/.test(process.argv[1] ?? '')) process.exit(3);\n");
  const { kit, url, board } = await kitBoard(t, [caseFile('a', { order: 1 })], () => ({ turns: [], judgements: [] }), { env: { NODE_OPTIONS: `--import=${pathToFileURL(ends).href}` } });

  const refused = await post(url, '/api/queue');

  assert.notEqual(refused.body.status, 'started', JSON.stringify(refused.body));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.ok(refused.body.message.includes(join(kit.target, 'queue.log')), refused.body.message);
  const hold = join(kit.target, 'queue.json');
  assert.ok(!existsSync(hold) || readJson(hold).pid !== board.pid, 'no hold names the board');
  assert.equal((await stateOf(url)).queue, null);
}));

// `run.mjs queue` from the kit checkout, as a process, in the board's
// environment: its exit status, its JSON and all it printed.
function runQueue(kit, claude) {
  const result = runBounded(process.execPath, [kit.script, 'queue'], { env: kitEnv(kit, claude) });
  return { status: result.status, output: JSON.parse(result.stdout || 'null'), report: `${result.stdout}${result.stderr}` };
}

// The review of the queue's runs: the worktree's change committed there and
// merged into main, and the kit checkout the board reads brought to it.
function reviewQueue(kit) {
  const worktree = join(kit.target, 'worktree');
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '--allow-empty', '-m', 'the review of the runs');
  git(worktree, 'push', '-q', 'origin', 'HEAD:main');
  git(kit.dir, 'pull', '-q', '--ff-only', 'origin', 'main');
}

// What the state says the queue passes over, by --cases list.
const passedOverOf = (state) => Object.fromEntries([...state.batches, ...state.assisted].map((run) => [run.cases.join(','), run.passedOver?.reason ?? null]));
// A repo's commit and every change in it, ignored files too.
const repoState = (dir) => ({ head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain', '--ignored') });

test('the state marks each batch the queue passes over and why, a retry makes a failed one eligible without writing to the repo, and the queue then runs it', showingChildLogs(async (t) => {
  const cases = [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3, assisted: 'it reads the terminal' })];
  const { kit, claude, url } = await kitBoard(t, cases, () => ({
    turns: [{ text: 'Done a.' }, { text: 'Done b.' }, { text: 'Done a again.' }],
    judgements: [{ grade: fail }, { grade: pass }, { grade: pass }],
  }));
  const first = runQueue(kit, claude);
  assert.equal(first.status, 0, first.report);
  const [{ folder }] = first.output.runs;
  reviewQueue(kit);

  const before = await stateOf(url);

  assert.deepEqual(passedOverOf(before), { a: 'failed', c: 'assisted' });
  const [failed] = before.batches;
  assert.deepEqual(failed.passedOver.lastRun, { date: readJson(join(folder, 'state.json')).createdAt, cases: ['a'], run: basename(folder) });
  assert.match(before.assisted[0].passedOver.why, /it reads the terminal/);
  const repos = [kit.dir, join(kit.target, 'worktree')].map(repoState);

  const notFailed = await post(url, '/api/retry', { cases: 'c' });
  const retried = await post(url, '/api/retry', { cases: 'a' });
  const again = await post(url, '/api/retry', { cases: 'a' });

  assert.equal(notFailed.status, 409, JSON.stringify(notFailed.body));
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual({ status: retried.body.status, run: retried.body.run, cases: retried.body.cases }, { status: 'retried', run: basename(folder), cases: ['a'] });
  assert.equal(again.status, 409, 'a retried batch is eligible already');
  assert.deepEqual([kit.dir, join(kit.target, 'worktree')].map(repoState), repos, 'a retry writes nothing to the repo');
  assert.deepEqual(passedOverOf(await stateOf(url)), { a: null, c: 'assisted' });

  const next = runQueue(kit, claude);

  assert.equal(next.status, 0, next.report);
  assert.deepEqual(next.output.runs.map((run) => run.cases), [['a']]);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/b', '/a']);
}));

test('the state shows a run stopped at the weekly threshold or on a rate-limit error, where, until when, and how it resumes', showingChildLogs(async (t) => {
  // On a fixed clock: each run stops, so neither waits.
  const { url } = await kitBoard(
    t,
    [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } }), caseFile('c', { order: 3 })],
    () => ({
      turns: [
        // Over the weekly threshold of 80 the fakes set, for a day.
        { text: 'Done a.', rateLimit: { seven_day: { utilization: 0.85, resetsIn: 86400 } } },
        { rateLimit: { status: 'rejected', five_hour: { utilization: 1, resetsIn: 600 } }, error: 'API Error: 429' },
      ],
      judgements: [{ grade: pass }],
    }),
    { at: FIXED_TIME },
  );

  const weekly = await post(url, '/api/start', { cases: 'a,b' });
  assert.equal(weekly.status, 200, JSON.stringify(weekly.body));
  assert.equal((await ended(weekly.body.folder)).exit, 1);
  const limited = await post(url, '/api/start', { cases: 'c' });
  assert.equal(limited.status, 200, JSON.stringify(limited.body));
  assert.equal((await ended(limited.body.folder)).exit, 1);
  const { runs } = await stateOf(url);

  const stoppedOf = (name) => runs.find((run) => run.run === name).stopped;
  const resume = (folder) => ({ by: 'auto', line: `node .claude/skills/uat/scripts/run.mjs auto --run ${folder}` });
  // The week resets a day after the fixed time, and the window the limit hit ten minutes after.
  assert.deepEqual(stoppedOf(weekly.body.run), { reason: 'weekly', what: 'before case b', at: FIXED_TIME.toISOString(), resetsAt: fixedTimePlus(86400), resume: resume(weekly.body.folder) });
  assert.deepEqual(stoppedOf(limited.body.run), { reason: 'rate-limit', what: 'on turn 1 of c', at: FIXED_TIME.toISOString(), resetsAt: fixedTimePlus(600), resume: resume(limited.body.folder) });
  for (const run of runs) assert.equal(run.waiting, null);
  // 0.85 or 85 % as a figure of its own, not the digits of a time such as 20.858Z.
  assert.doesNotMatch(JSON.stringify(runs), /(?<![\d.])0\.85(?!\d)|(?<![\d.])85 ?%|utilization/, 'no quota figure in the state');
  // Every time the state holds is the fixed time or a reset after it.
  const chosen = [FIXED_TIME.toISOString(), fixedTimePlus(600), fixedTimePlus(86400)];
  const times = timesIn(JSON.stringify(runs));
  assert.ok(times.length > 0, 'the state holds times');
  assert.deepEqual(times.filter((time) => !chosen.includes(time)), [], 'no time the test did not choose');
}));

test('the log endpoint returns a run\'s log from where the last read ended, as it grows', showingChildLogs(async (t) => {
  // Over the threshold of 90 the fakes set, for an hour: the run waits before
  // b however long a's judgement takes, and the stop ends that wait.
  const { kit, url, claude } = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })], () => ({
    turns: [{ text: 'Done a.', rateLimit: { five_hour: { utilization: 0.95, resetsIn: 3600 } } }, { text: 'Done b.' }],
    judgements: [{ grade: pass }, { grade: pass }],
  }));
  const started = await post(url, '/api/queue');
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const waiting = await waitingRun(url);
  const log = (from) => getJson(new URL(`/api/log?run=${encodeURIComponent(waiting.run)}&from=${from}`, url));
  const first = await log(0);

  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.match(first.body.text, /waiting until .* before case b/);
  assert.equal(first.body.next, Buffer.byteLength(first.body.text));
  const stop = await post(url, '/api/stop');
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  await ended(waiting.folder);
  await until(() => !existsSync(join(kit.target, 'queue.json')), 'the end of the queue');
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a'], 'b never starts');
  const rest = await log(first.body.next);
  const whole = await log(0);
  const none = await log(whole.body.next);

  assert.equal(rest.body.from, first.body.next);
  assert.match(rest.body.text, /"status": "stop-requested"/);
  assert.doesNotMatch(rest.body.text, /waiting until/, 'only what was written since');
  assert.equal(whole.body.text, `${first.body.text}${rest.body.text}`);
  assert.equal(none.body.text, '');
  assert.equal(none.body.next, whole.body.next);

  for (const run of ['nowhere', '..', 'worktree']) {
    const refused = await getJson(new URL(`/api/log?run=${encodeURIComponent(run)}`, url));
    assert.equal(refused.status, 404, `${run}: ${JSON.stringify(refused.body)}`);
  }
}));

// The morning review: finished runs in a kit's UAT_TARGET, made with the
// kit's run.mjs as a conductor makes them, and the review the board serves.

// A run folder `name` in the kit's UAT_TARGET, over the kit's cases: each of
// `steps` is one case's step, in order, graded with its `grades`, or skipped
// with `skip`, after a reset of its first try with `reset`, and with a drift
// answer recorded with `drift`. The run's report runs unless `finished` is
// false. `launch` is the launch record a board or queue start leaves, and
// `script` the run.mjs that makes the run, the kit's by default. Each
// command runs as a process the test awaits, never one it blocks on: a test
// blocked past the board's keep-alive timeout would reuse a connection the
// board has closed.
async function fixtureRun(kit, name, steps, { finished = true, launch, script = kit.script } = {}) {
  const runDir = join(kit.target, name);
  const cli = async (command, ...args) => {
    const { status, signal, stdout, stderr } = await startBounded(process.execPath, [script, command, '--run', runDir, ...args]).exited;
    if (status !== 0 || signal !== null) throw new Error(`${command} failed: ${stdout}${stderr}`);
  };
  await cli('init', '--source', kit.source, '--cases', steps.map((step) => step.case).join(','));
  for (const step of steps) {
    if (step.skip) {
      await cli('skip', '--reason', step.skip);
      continue;
    }
    await cli('next');
    if (step.reset) {
      await cli('reset', '--case', step.case);
      await cli('next');
    }
    if (step.drift) await cli('drift', '--when', 'A question the case does not hold', '--intent', 'Take the first option', '--reason', 'the case never asked it');
    await cli('check');
    const grades = join(kit.root, `grades-${name}-${step.case}.json`);
    writeFileSync(grades, JSON.stringify(step.grades));
    await cli('record', '--grades', grades);
    // What the UAT driver records once it stopped what the step left running.
    if (step.leftRunning) writeFileSync(join(runDir, 'steps', step.case, 'left-running.json'), JSON.stringify(step.leftRunning));
  }
  if (finished) await cli('report');
  if (launch) writeFileSync(join(runDir, 'launch.json'), JSON.stringify(launch));
  return runDir;
}

const reviewOf = async (url) => getJson(new URL('/api/review', url));

// The queue's worktree in the kit's UAT_TARGET, at origin/main, as a board
// start or the queue makes it, and its run.mjs: a run made with it ran its
// cases there, so it closes on the board.
function queueWorktreeOf(kit) {
  const worktree = join(kit.target, 'worktree');
  git(kit.dir, 'worktree', 'add', '-q', '--no-track', '-B', 'uat/queue', worktree, kit.originMain());
  return { worktree, script: join(worktree, '.claude', 'skills', 'uat', 'scripts', 'run.mjs') };
}
const nothingToReplay = () => ({ turns: [], judgements: [] });
const passing = (line, judge = []) => ({ verdict: 'Pass', line, judge, findings: [] });

const holdsHello = { file: 'README.md', matches: 'hello' };
const explains = 'the skill says what it is about to change';
const names = 'it names the file it changed';
const runs = 'its check passes';
const quotes = 'it quotes the plan';
const builds = 'it adds a build target';
const reviewCases = [
  caseFile('clean', { order: 1, assertions: [holdsHello] }),
  caseFile('uncited', { order: 2, assertions: [holdsHello, { judge: explains }, { judge: names }, { judge: quotes }, { judge: builds }] }),
  caseFile('failed', { order: 3, assertions: [{ file: 'missing.md' }] }),
  caseFile('drifted', { order: 4 }),
  caseFile('reset', { order: 5 }),
  caseFile('cited', { order: 6, assertions: [{ judge: explains }, { judge: names }, { judge: runs }, { judge: quotes }, { judge: builds }] }),
  caseFile('skipped', { order: 7 }),
  caseFile('server', { order: 8 }),
];
const leftServer = { pid: 4242, commandLine: 'node node_modules/tsx/dist/cli.mjs src/server.ts', executable: 'node.exe', stoppedAt: '2026-01-01T00:30:00.000Z' };

test('the review holds each unreviewed run that closes here, newest first, each with first its cases that need a look and why, then its clean passes, with what review.md holds and the ref of a run not at main, and holds apart a run closed elsewhere', showingChildLogs(async (t) => {
  const { kit, url } = await kitBoard(t, reviewCases, nothingToReplay);
  const { script } = queueWorktreeOf(kit);
  // The later run's folder, run-b, sorts after the earlier one's by name: the
  // review puts the newest run first, never by the folder names.
  await fixtureRun(kit, 'run-a', [
    { case: 'clean', grades: passing('README.md still says hello.') },
    { case: 'uncited', grades: passing('The skill explained itself.', [
      { id: 1, result: 'pass', evidence: 'it looked right' },
      { id: 2, result: 'pass', evidence: 'docs/notes.md holds the note, at no line named' },
      { id: 3, result: 'pass', evidence: 'the plan looked "fine"' },
      { id: 4, result: 'pass', evidence: 'the target is in `Makefile`' },
    ]) },
    { case: 'failed', grades: { verdict: 'Fail', line: 'The skill never wrote missing.md.', judge: [], findings: [{ kind: 'skill', text: 'the skill stops before it writes' }, { kind: 'environment', text: 'the clone was slow' }] } },
    { case: 'drifted', drift: true, grades: passing('Done, after a question the case did not hold.') },
  ], { script });
  await fixtureRun(kit, 'run-b', [
    { case: 'reset', reset: true, grades: passing('Done on its second try.') },
    { case: 'cited', grades: passing('The skill said what it changed.', [
      { id: 1, result: 'pass', evidence: 'its last message says "I will add a note to README.md"' },
      { id: 2, result: 'pass', evidence: 'docs/notes.md:3 holds the note it wrote' },
      { id: 3, result: 'pass', evidence: 'the check printed `ok 3 tests`' },
      { id: 4, result: 'pass', evidence: 'the plan opens “Add a note first”' },
      { id: 5, result: 'pass', evidence: 'Makefile:12 holds the new target' },
    ]) },
    { case: 'skipped', skip: 'An assisted case, which only runs with a person.' },
    { case: 'server', leftRunning: [leftServer], grades: passing('Done, with the server it started left running.') },
  ], { script, launch: { by: 'board', ref: 'feature/x', commit: kit.originMain(), pid: 0, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T01:00:00.000Z', exit: 0 } });
  // Conducted from the kit checkout, the newest of all, so its ledger change
  // is there, not in the worktree.
  await fixtureRun(kit, 'run-c', [{ case: 'clean', grades: passing('README.md says hello, from another checkout.') }]);

  const review = await reviewOf(url);

  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.body.main, kit.originMain(), 'unreviewed against origin/main');
  assert.equal(review.body.fetched, true);
  assert.deepEqual(review.body.runs.map(({ run, by, ref, cases }) => ({ run, by, ref, cases })), [
    { run: 'run-b', by: 'board', ref: 'feature/x', cases: ['reset', 'cited', 'skipped', 'server'] },
    { run: 'run-a', by: null, ref: null, cases: ['clean', 'uncited', 'failed', 'drifted'] },
  ], 'newest first, each with its cases in run order');
  assert.deepEqual(review.body.runs.map((run) => run.entries.map((each) => [each.run, each.case, each.look])), [
    [
      ['run-b', 'skipped', ['not-passed']],
      ['run-b', 'reset', ['reset']],
      ['run-b', 'server', ['left-running']],
      ['run-b', 'cited', []],
    ],
    [
      ['run-a', 'failed', ['not-passed']],
      ['run-a', 'drifted', ['drift']],
      ['run-a', 'uncited', ['uncited-evidence']],
      ['run-a', 'clean', []],
    ],
  ], 'within a run, each case that needs a look by its first reason, then each clean pass, and no case of another run');
  assert.deepEqual(review.body.elsewhere.map(({ run, cases, entries }) => ({ run, cases, look: entries.map((each) => each.look) })), [
    { run: 'run-c', cases: ['clean'], look: [[]] },
  ], 'a run conducted from another checkout is held apart, with its cases');
  const byId = Object.fromEntries(review.body.runs.flatMap((run) => run.entries).map((each) => [each.case, each]));
  assert.deepEqual(byId.failed, {
    run: 'run-a',
    ref: null,
    case: 'failed',
    title: 'failed',
    verdict: 'Fail',
    line: 'The skill never wrote missing.md.',
    assertions: [{ name: 'missing.md', ok: false, detail: 'the file does not exist' }],
    criteria: [],
    findings: { skill: ['the skill stops before it writes'], environment: ['the clone was slow'] },
    drift: 0,
    resets: 0,
    leftRunning: [],
    look: ['not-passed'],
  });
  assert.deepEqual(byId.server.leftRunning, [leftServer], 'what the driver stopped, from the step folder');
  assert.deepEqual(byId.uncited.criteria[0], { criterion: explains, result: 'pass', evidence: 'it looked right', cited: false });
  assert.deepEqual(byId.uncited.criteria.map((criterion) => criterion.cited), [false, false, false, false], 'a file named without its line, in backticks or not, or a quote of one word, cites nothing');
  assert.deepEqual(byId.cited.criteria.map((criterion) => criterion.cited), [true, true, true, true, true], "a quote, a file and line, a command's output, a typographic quote, a file with no extension and its line");
  assert.deepEqual([byId.drifted.drift, byId.reset.resets, byId.reset.ref], [1, 1, 'feature/x']);
  assert.deepEqual([byId.skipped.verdict, byId.skipped.line, byId.skipped.assertions], ['Not run', 'An assisted case, which only runs with a person.', []]);
  assert.deepEqual(byId.clean.assertions, [{ name: 'README.md', ok: true }]);

  assert.deepEqual((await reviewOf(url)).body, review.body, 'the same review every time');
  assert.deepEqual((await stateOf(url)).reported, ['run-a', 'run-b', 'run-c'], 'the state names each run whose report has run, for the page to read the review again when one is added');
}));

test('a run whose ledger change is on origin/main, or whose report has not run, is not in the review, and with no finished run the review is empty', showingChildLogs(async (t) => {
  const { kit, url } = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 })], nothingToReplay);
  assert.deepEqual((await reviewOf(url)).body, { main: null, fetched: false, runs: [], elsewhere: [] }, 'no run folder yet');
  const { worktree, script } = queueWorktreeOf(kit);
  await fixtureRun(kit, 'first', [{ case: 'a', grades: passing('Done a.') }], { script });
  assert.deepEqual((await reviewOf(url)).body.runs.map((run) => run.run), ['first']);

  // The review of the first run merges its ledger change into main.
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'the review of the first run');
  git(worktree, 'push', '-q', 'origin', 'HEAD:main');
  await fixtureRun(kit, 'second', [{ case: 'b', grades: passing('Done b.') }], { script });
  await fixtureRun(kit, 'under-way', [{ case: 'a', grades: passing('Done a again.') }, { case: 'b', grades: passing('Done b again.') }], { finished: false, script });

  const review = await reviewOf(url);

  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.body.main, kit.originMain());
  assert.deepEqual(review.body.runs.map((run) => run.run), ['second']);
  assert.deepEqual(review.body.runs[0].entries.map((each) => [each.run, each.case, each.look]), [['second', 'b', []]]);
  assert.deepEqual(review.body.elsewhere, []);
}));

test('when origin cannot be fetched, the review is read against the origin/main fetched last, and says why', showingChildLogs(async (t) => {
  const { kit, url } = await kitBoard(t, [caseFile('a', { order: 1 })], nothingToReplay);
  await fixtureRun(kit, 'offline', [{ case: 'a', grades: passing('Done a.') }]);
  const fetchedLast = kit.originMain();
  renameSync(kit.origin, `${kit.origin}-unreachable`);

  const review = await reviewOf(url);

  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.body.main, fetchedLast);
  assert.equal(review.body.fetched, false);
  assert.match(review.body.fetchError, /git fetch origin main failed/);
  // With no queue's worktree in UAT_TARGET, no run closes here: each is held
  // apart, and the review is empty.
  assert.deepEqual(review.body.runs, []);
  assert.deepEqual(review.body.elsewhere.map((run) => run.run), ['offline']);
}));

// Closing the morning review: the night's runs in the queue's worktree, and
// the steps from the batch issues to the pull request, each in two calls.

const close = (url, body) => post(url, '/api/close', body);
const STEPS = ['issue', 'report', 'commit', 'push', 'pr', 'clean'];

// A night of two unreviewed runs in the queue's worktree: `a`, which the
// board started and passed, and `run-b`, conducted there by hand, where `b`
// failed after a drift answer. An open "UAT batch 7" issue tracks `b`, and the
// board has listed it. The grader named a file in a's run folder by its path.
async function closingNight(t) {
  const graded = (hold) => ({ ...pass, line: `It wrote ${join(dirname(hold), 'target', 'notes.md')}.` });
  const board = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 })], (hold) => ({ turns: [{ text: 'Done a.' }], judgements: [{ grade: graded(hold) }] }), {
    issues: [{ number: 7, title: 'UAT batch 7', body: 'Runs:\n\n--cases b\n' }],
  });
  const { kit, url } = board;
  const started = await post(url, '/api/start', { cases: 'a' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await ended(started.body.folder);
  const worktree = join(kit.target, 'worktree');
  const script = join(worktree, '.claude', 'skills', 'uat', 'scripts', 'run.mjs');
  const runB = await fixtureRun(kit, 'run-b', [{ case: 'b', drift: true, grades: fail }], { script });
  await stateOf(url);
  return { ...board, worktree, script, runA: started.body.folder, nameA: started.body.run, runB };
}

// The parts of a step's commands that say what runs: where, what, and its input.
const ran = (commands) => commands.map(({ cwd, argv, input }) => ({ cwd: realpathSync.native(cwd), argv, ...(input === undefined ? {} : { input }) }));

test('the issue step returns its exact gh commands and runs nothing, refuses a confirmation of other commands, and once confirmed opens each batch\'s issue or comments each run on the open one', showingChildLogs(async (t) => {
  const night = await closingNight(t);
  const { kit, url, worktree, runA, runB } = night;
  // Conducted from the kit checkout, so its ledger change is there, not in the worktree.
  const byHand = await fixtureRun(kit, 'by-hand', [{ case: 'a', grades: passing('Done a by hand.') }]);
  const before = night.ghCalls().length;

  const plan = await close(url, { step: 'issue' });

  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.status, 'confirm');
  const [command, comment] = plan.body.commands;
  assert.deepEqual(plan.body.commands.map((each) => [each.cwd, each.argv]), [
    [command.cwd, ['gh', 'issue', 'create', '--title', 'UAT batch from a', '--body-file', '-']],
    [command.cwd, ['gh', 'issue', 'comment', '7', '--body-file', '-']],
  ]);
  assert.ok(sameFolder(command.cwd, worktree), 'in the queue\'s worktree');
  assert.equal(command.line, 'gh issue create --title "UAT batch from a" --body-file -');
  assert.match(command.input, /^--cases a$/m, 'the body names the run\'s --cases list on a line of its own');
  assert.doesNotMatch(command.input, /[A-Za-z]:\\|\/tmp\/|uat-/, 'and no path');
  assert.match(command.input, /It wrote <UAT_TARGET>[\\/]notes\.md\./, 'the path the grader wrote, named as UAT_TARGET');
  assert.match(comment.input, /^## `run-b`\n\n```text\n--cases b\n```\n\n/, 'the comment on the open issue is a section of a new issue\'s body: the run, its --cases list in a text block');
  assert.match(comment.input, /^- \*\*Fail: b\*\*/m, 'and its summary');
  assert.doesNotMatch(comment.input, /[A-Za-z]:\\|\/tmp\/|uat-/, 'with no path');
  assert.equal(plan.body.warning, null, 'gh has listed the open issues');
  assert.deepEqual(plan.body.links, [{ cases: ['b'], runs: ['run-b'], issue: 7 }]);
  assert.deepEqual(plan.body.elsewhere, [{ run: 'by-hand', folder: byHand }], 'a run whose ledger change is elsewhere is named, and left out');
  assert.equal(night.ghCalls().length, before, 'the first call runs nothing');
  assert.equal(existsSync(join(runB, 'closing.json')), false);

  const other = await close(url, { step: 'issue', confirm: 'f'.repeat(64) });
  const misplaced = await close(url, { step: 'report', confirm: plan.body.confirm });

  assert.equal(other.status, 409, JSON.stringify(other.body));
  assert.match(other.body.message, /not a confirmation of the commands the issue step runs now/);
  assert.equal(misplaced.status, 409, JSON.stringify(misplaced.body));
  assert.equal(night.ghCalls().length, before, 'a refused confirmation runs nothing');

  const confirmed = await close(url, { step: 'issue', confirm: plan.body.confirm });

  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, 'ran');
  const created = night.ghCalls().slice(before);
  assert.deepEqual(created.map((call) => call.args), [command.argv.slice(1), comment.argv.slice(1)], 'it opens one issue and comments on the other, and edits no body');
  assert.deepEqual(created.map((call) => call.stdin), [command.input, comment.input]);
  assert.deepEqual([readJson(join(runA, 'closing.json')).issue, readJson(join(runB, 'closing.json')).issue], [100, 7]);
  assert.equal((await close(url, { step: 'issue' })).body.status, 'done');
}));

// Runs `step` in its two calls: what it would run, which must run nothing,
// then the run of that, confirmed. Returns the first call's answer.
async function confirmStep(night, body) {
  const calls = night.ghCalls().length;
  const plan = await close(night.url, body);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.status, 'confirm', JSON.stringify(plan.body));
  assert.equal(night.ghCalls().length, calls, `the first call of ${body.step} runs nothing`);
  const confirmed = await close(night.url, { ...body, confirm: plan.body.confirm });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, 'ran');
  assert.equal((await close(night.url, body)).body.status, 'done', `${body.step} is done once it ran`);
  return plan.body;
}

test('confirmed in order, the steps leave one commit of the ledger and drift of every unreviewed run, a pushed branch, and one pull request that closes or links each batch issue', showingChildLogs(async (t) => {
  const night = await closingNight(t);
  const { kit, url, worktree, script, runA, runB, nameA } = night;

  // Each step waits for the one before it.
  for (const step of ['report', 'commit', 'push', 'pr']) {
    const early = await close(url, { step });
    assert.equal(early.status, 409, `${step}: ${JSON.stringify(early.body)}`);
    assert.match(early.body.message, /comes after the \w+ step, which has commands left to run/);
  }
  const unknown = await close(url, { step: 'merge' });
  assert.equal(unknown.status, 400, JSON.stringify(unknown.body));

  await confirmStep(night, { step: 'issue' });
  const report = await confirmStep(night, { step: 'report' });
  assert.deepEqual(ran(report.commands), [
    { cwd: realpathSync.native(worktree), argv: [process.execPath, script, 'report', '--run', runA, '--issue', '100'] },
    { cwd: realpathSync.native(worktree), argv: [process.execPath, script, 'report', '--run', runB, '--issue', '7'] },
  ]);
  const ledger = readJson(join(worktree, '.claude', 'skills', 'uat', 'ledger.json'));
  assert.deepEqual([ledger.a.issue, ledger.b.issue], [100, 7]);

  const changed = git(worktree, 'status', '--porcelain');
  const commit = await confirmStep(night, { step: 'commit' });
  assert.deepEqual(commit.files, ['.claude/skills/uat/cases/b.json', '.claude/skills/uat/ledger.json'], 'the ledger, and the case the drift changed');
  assert.deepEqual(commit.commands.map((each) => each.argv.slice(0, 2)), [['git', 'add'], ['git', 'commit']]);
  assert.match(commit.commands[1].line, /^git commit -q -m "chore\(uat\): the ledger and drift of 2 UAT runs, [^"]*" -- /);
  assert.notEqual(changed, '');
  assert.equal(git(worktree, 'status', '--porcelain'), '', 'nothing left uncommitted');
  assert.equal(git(worktree, 'rev-list', '--count', `${kit.originMain()}..uat/queue`), '1', 'one commit for the night');
  assert.deepEqual(git(worktree, 'show', '--name-only', '--format=', 'uat/queue').split('\n'), commit.files);

  // A confirmation of the push of a branch that has moved since is refused.
  const stale = await close(url, { step: 'push' });
  git(worktree, 'commit', '-q', '--allow-empty', '-m', 'a commit after the push was shown');
  const moved = await close(url, { step: 'push', confirm: stale.body.confirm });
  assert.equal(moved.status, 409, JSON.stringify(moved.body));
  assert.match(moved.body.message, /not a confirmation of the commands the push step runs now/);
  git(worktree, 'reset', '-q', '--hard', 'HEAD~1');
  const push = await confirmStep(night, { step: 'push' });
  assert.deepEqual(push.commands.map((each) => each.line), ['git push origin uat/queue']);
  assert.equal(git(kit.origin, 'rev-parse', 'uat/queue'), git(worktree, 'rev-parse', 'uat/queue'), 'origin holds the branch');

  const before = night.ghCalls().length;
  const pr = await confirmStep(night, { step: 'pr' });
  const [opened] = night.ghCalls().slice(before);
  assert.deepEqual(opened.args, ['pr', 'create', '--base', 'main', '--head', 'uat/queue', '--title', pr.commands[0].argv[8], '--body-file', '-']);
  assert.match(pr.commands[0].argv[8], /^UAT review of 2 runs, from \d{4}-\d\d-\d\d$/);
  assert.equal(opened.stdin, pr.commands[0].input);
  assert.match(opened.stdin, /^Closes #100$/m, 'a closes the issue its pass reports');
  assert.match(opened.stdin, /^Refs #7$/m, 'b failed, so its issue stays open, linked');
  assert.ok(opened.stdin.includes(`\`${nameA}\``) && opened.stdin.includes('`run-b`'), 'each run named');
  assert.doesNotMatch(opened.stdin, /[A-Za-z]:\\|\/tmp\/|uat-/, 'and no path');
  for (const folder of [runA, runB]) assert.equal(readJson(join(folder, 'closing.json')).pr, 'https://github.com/uat/scratch/pull/101');
  assert.deepEqual(night.ghCalls().filter((call) => call.args[1] === 'create').map((call) => call.args.slice(0, 2).join(' ')), ['issue create', 'pr create'], 'one issue and one pull request');
}));

// A board over the cases a, b and c, with the queue's worktree, whose fake gh
// lists `issues`, and a night of the runs `runs`, each `[name, steps]` run
// there in that order.
async function batchNight(t, issues, runs) {
  const board = await kitBoard(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3 })], nothingToReplay, { issues });
  const { worktree, script } = queueWorktreeOf(board.kit);
  const folders = {};
  for (const [name, steps] of runs) folders[name] = await fixtureRun(board.kit, name, steps, { script });
  await stateOf(board.url);
  return { ...board, worktree, script, folders };
}

test('the runs of one batch in a night, known by its first case whatever their --cases lists, get one issue and one Closes or Refs line, which closes when the latest of them passed every case it ran', showingChildLogs(async (t) => {
  const night = await batchNight(t, [], [
    ['first', [{ case: 'a', grades: passing('Done a.') }, { case: 'b', grades: fail }, { case: 'c', grades: passing('Done c.') }]],
    ['retry', [{ case: 'a', grades: passing('Done a again.') }, { case: 'c', grades: passing('Done c again.') }]],
  ]);

  const issue = await confirmStep(night, { step: 'issue' });

  assert.deepEqual(issue.commands.map((each) => each.argv), [['gh', 'issue', 'create', '--title', 'UAT batch from a', '--body-file', '-']], 'one issue for both runs');
  const sections = [...issue.commands[0].input.matchAll(/^## `([^`]+)`\n\n```text\n--cases (\S+)\n```$/gm)].map(([, run, list]) => [run, list]);
  assert.deepEqual(sections, [['first', 'a,b,c'], ['retry', 'a,c']], 'its body names each run with its own --cases list');
  assert.deepEqual(issue.links, []);
  for (const step of ['report', 'commit', 'push']) await confirmStep(night, { step });
  const pr = await confirmStep(night, { step: 'pr' });
  assert.deepEqual(pr.commands[0].input.match(/^(Closes|Refs) #\d+$/gm), ['Closes #100'], 'one line for the batch, which closes its issue: the retry, the latest run, passed every case it ran');
}));

test('the issue step links a batch to the oldest open issue that names a list from its first case, warns of the others as duplicates, takes a link by first case or by --cases list, and comments the run there', showingChildLogs(async (t) => {
  const night = await batchNight(t, [
    { number: 12, title: 'UAT batch 12', body: 'Runs:\n\n--cases a,b\n' },
    { number: 9, title: 'UAT batch 9', body: 'Runs:\n\n`a`\n' },
  ], [['run-a', [{ case: 'a', grades: passing('Done a.') }]]]);
  const { url, folders } = night;
  const before = night.ghCalls().length;

  const plan = await close(url, { step: 'issue' });
  const byList = await close(url, { step: 'issue', links: { 'a,b': 12 } });

  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.deepEqual(plan.body.commands.map((each) => each.argv), [['gh', 'issue', 'comment', '9', '--body-file', '-']]);
  assert.match(plan.body.commands[0].input, /^## `run-a`\n\n```text\n--cases a\n```\n/);
  assert.deepEqual(plan.body.links, [{ cases: ['a'], runs: ['run-a'], issue: 9 }]);
  assert.match(plan.body.warning, /#12 also tracks the batch from a: close it as a duplicate of #9/);
  assert.equal(byList.status, 200, JSON.stringify(byList.body));
  assert.deepEqual(byList.body.commands.map((each) => each.argv), [['gh', 'issue', 'comment', '12', '--body-file', '-']], 'a link keyed by a whole --cases list is read by its first case');
  assert.match(byList.body.warning, /#9 also tracks the batch from a: close it as a duplicate of #12/);

  const linked = await confirmStep(night, { step: 'issue', links: { a: 12 } });

  assert.deepEqual(linked.links, [{ cases: ['a'], runs: ['run-a'], issue: 12 }]);
  assert.deepEqual(night.ghCalls().slice(before).map((call) => call.args.slice(0, 3)), [['issue', 'comment', '12']], 'a comment, and no edit of the issue\'s body');
  assert.equal(readJson(join(folders['run-a'], 'closing.json')).issue, 12);
}));

test('the issue step refuses runs of one batch that recorded different issues, naming them, until a link chooses one, and then comments there each run reported elsewhere', showingChildLogs(async (t) => {
  const night = await batchNight(t, [], [
    ['first', [{ case: 'a', grades: passing('Done a.') }, { case: 'b', grades: fail }]],
    ['retry', [{ case: 'a', grades: passing('Done a again.') }]],
  ]);
  const { url, folders } = night;
  writeFileSync(join(folders.first, 'closing.json'), JSON.stringify({ issue: 5 }));
  writeFileSync(join(folders.retry, 'closing.json'), JSON.stringify({ issue: 6 }));

  const refused = await close(url, { step: 'issue' });
  const chosen = await close(url, { step: 'issue', links: { a: 6 } });

  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.message, /#5/);
  assert.match(refused.body.message, /#6/);
  assert.match(refused.body.message, /"links"/);
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.deepEqual(chosen.body.commands.map((each) => each.argv), [['gh', 'issue', 'comment', '6', '--body-file', '-']]);
  assert.match(chosen.body.commands[0].input, /^## `first`\n\n```text\n--cases a,b\n```\n/, 'the run reported in #5 is reported in #6 too');
  assert.deepEqual(chosen.body.links, [{ cases: ['a'], runs: ['first', 'retry'], issue: 6 }]);
}));

test('clean, once the pull request is open, and still once it merged, names each case of the run that did not pass before it runs, and keeps the run\'s record', showingChildLogs(async (t) => {
  const night = await closingNight(t);
  const { url, script, worktree, runA, runB, nameA } = night;
  const early = await close(url, { step: 'clean', run: 'run-b' });
  assert.equal(early.status, 409, JSON.stringify(early.body));
  assert.match(early.body.message, /no pull request open for its review yet/);
  assert.deepEqual((await stateOf(url)).closed, []);
  for (const step of ['issue', 'report', 'commit', 'push', 'pr']) await confirmStep(night, { step });
  assert.deepEqual((await stateOf(url)).closed, [nameA, 'run-b'].sort(), 'the state names each run to clean');

  // The pull request merges, and the review, which fetches origin, holds no run.
  git(worktree, 'push', '-q', 'origin', 'uat/queue:main');
  assert.deepEqual((await reviewOf(url)).body.runs, []);
  const passed = await close(url, { step: 'clean', run: nameA });
  const unnamed = await close(url, { step: 'clean' });
  const nowhere = await close(url, { step: 'clean', run: 'nowhere' });
  const cleaned = await confirmStep(night, { step: 'clean', run: 'run-b' });

  assert.deepEqual([passed.body.notPassed, passed.body.warning], [[], null]);
  assert.equal(unnamed.status, 400, JSON.stringify(unnamed.body));
  assert.equal(nowhere.status, 404, JSON.stringify(nowhere.body));
  assert.deepEqual(cleaned.notPassed, [{ case: 'b', verdict: 'Fail' }]);
  assert.match(cleaned.warning, /^b \(Fail\) did not pass: clean deletes its working copy and session log/);
  assert.deepEqual(ran(cleaned.commands).map((each) => each.argv), [[process.execPath, script, 'clean', '--run', runB]]);
  assert.equal(existsSync(join(runB, 'steps')), false, 'its working copies are gone');
  for (const kept of ['summary.md', 'review.md', 'state.json']) assert.ok(existsSync(join(runB, kept)), kept);
  assert.ok(existsSync(join(runA, 'steps')), 'a run not cleaned keeps its working copies');
  assert.deepEqual((await stateOf(url)).closed, [nameA], 'a cleaned run is no longer offered');
}));

test('a night whose run the board started at another ref is committed on top of origin/main, so its pull request carries the night\'s commit alone', showingChildLogs(async (t) => {
  const { kit, url, ghCalls } = await kitBoard(t, [caseFile('a', { order: 1 })], () => ({ turns: [{ text: 'Done a.' }], judgements: [{ grade: pass }] }));
  // A ticket's branch, pushed before it merges, with a commit main lacks.
  git(kit.dir, 'switch', '-q', '-c', 'ticket');
  writeFileSync(join(kit.dir, 'ticket.txt'), 'the ticket\'s change\n');
  git(kit.dir, 'add', '-A');
  git(kit.dir, 'commit', '-q', '-m', 'the ticket');
  git(kit.dir, 'push', '-q', 'origin', 'ticket');
  git(kit.dir, 'switch', '-q', 'main');
  const started = await post(url, '/api/start', { cases: 'a', ref: 'ticket' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await ended(started.body.folder);
  const worktree = join(kit.target, 'worktree');
  const night = { url, ghCalls };
  for (const step of ['issue', 'report']) await confirmStep(night, { step });

  const commit = await confirmStep(night, { step: 'commit' });

  assert.deepEqual(commit.commands[0].argv, ['git', 'checkout', '-q', '-B', 'uat/queue', kit.originMain()], 'first back to origin/main, the night\'s changes carried over');
  assert.equal(git(worktree, 'rev-parse', 'uat/queue^'), kit.originMain(), 'the night\'s commit sits on origin/main');
  assert.deepEqual(git(worktree, 'show', '--name-only', '--format=', 'uat/queue').split('\n'), ['.claude/skills/uat/ledger.json']);
  assert.equal(existsSync(join(worktree, 'ticket.txt')), false, 'and carries nothing of the ticket');
}));

test('the page offers the steps that close the review in their order, each showing its commands and their input before the button that runs them', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir);
  const html = await (await fetch(output.url, { signal: AbortSignal.timeout(BOARD_WAIT) })).text();

  const table = html.match(/const CLOSE_STEPS = \[([\s\S]*?)\n\];/)?.[1];
  assert.ok(table, 'the page names the steps in one table');
  assert.deepEqual([...table.matchAll(/^\s*\['(\w+)'/gm)].map(([, step]) => step), STEPS);
  // A step's card shows each command's line and input, then its button,
  // which sends back the confirmation of what it showed.
  const card = html.match(/function stepCard\([\s\S]*?\n\}/)?.[0];
  assert.ok(card, 'one function draws a step');
  assert.ok(card.indexOf('command.line') < card.indexOf('actionButton('), 'the commands come before the button that runs them');
  assert.match(card, /confirm: plan\.confirm/, 'which sends back the confirmation of what the step showed');
  assert.match(card, /command\.input/);
});

test('the page shows why the queue passes over a batch, and offers a failed one a retry that sends the batch\'s --cases list', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir);
  const html = await (await fetch(output.url, { signal: AbortSignal.timeout(BOARD_WAIT) })).text();

  const shown = html.match(/function passedOverItem\([\s\S]*?\n\}/)?.[0];
  assert.ok(shown, 'one function draws why the queue passes a run over');
  assert.match(shown, /passedOver\.why/, 'it shows the reason the state gives');
  assert.match(shown, /reason === 'failed'/, 'and a retry for a failed batch alone');
  assert.match(shown, /call\('retry', \{ body: \{ cases: run\.cases\.join\(','\) \} \}\)/, 'which sends its --cases list to the retry endpoint');
  const card = html.match(/function runCard\([\s\S]*?\n\}/)?.[0];
  assert.match(card, /passedOverItem\(run\)/, 'each batch and assisted run shows it');
});
