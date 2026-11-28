// The UAT board, driven through its HTTP API: each test starts `run.mjs board`
// on a free port, over throwaway UAT case files and fixture runs, and calls
// its endpoints with fetch. A fake `gh` on PATH stands for GitHub.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { caseFile, git, makeRun, runScript, tempDir } from './uat-fixtures.mjs';

const fakeGhScript = fileURLToPath(new URL('./uat-fake-gh.mjs', import.meta.url));

// Makes the folder that holds the cases a git repo, as the kit is, with one
// commit, so the board can read its release tags.
function commitKit(run) {
  if (!existsSync(join(run.root, '.git'))) git(run.root, 'init', '-q', '-b', 'main');
  git(run.root, 'commit', '-q', '--allow-empty', '-m', 'kit');
}

// A fake gh on PATH that prints `issues`, or fails as gh does when it is not
// logged in when `issues` is null, and records its calls.
function fakeGh(root, issues) {
  const dir = join(root, 'fake-gh');
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${fakeGhScript}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh.cmd'), `@"${process.execPath}" "${fakeGhScript}" %*\r\n`);
  const callsFile = join(dir, 'calls.jsonl');
  const env = { ...process.env, FAKE_GH_CALLS: callsFile };
  for (const key of ['UAT_TARGET', 'UAT_SOURCE', 'FAKE_GH_ISSUES']) delete env[key];
  if (issues !== null) {
    const issuesFile = join(dir, 'issues.json');
    writeFileSync(issuesFile, JSON.stringify(issues));
    env.FAKE_GH_ISSUES = issuesFile;
  }
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`;
  const calls = () => (existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { env, calls };
}

// Starts the board and resolves once it prints its address, with what it
// printed. The board is stopped when the test ends.
function startBoard(t, env, ...args) {
  const child = spawn(process.execPath, [runScript, 'board', ...args], { env });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  return new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      try {
        resolve({ output: JSON.parse(stdout), child });
      } catch {
        // Not the whole object yet.
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => reject(new Error(`board exited ${status}: ${stdout}${stderr}`)));
  });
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
  const cli = (command, ...args) => spawnSync(process.execPath, [runScript, command, '--run', runDir, ...args], { encoding: 'utf8' });
  const init = cli('init', '--source', run.source, '--cases-dir', run.casesDir, '--cases', cases.join(','));
  assert.equal(init.status, 0, init.stdout + init.stderr);
  return { runDir, cli };
}

async function getJson(url) {
  const response = await fetch(url);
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
    },
  ]);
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

test('each batch names its open "UAT batch N" issue, as gh lists them at most once a minute, whether it needs UAT_GH_TOKEN, and its /uat line', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3, shell: ['gh issue list --repo owner/scratch'] })]);
  commitKit(run);
  const gh = fakeGh(run.root, [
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
  const response = await fetch(output.url);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.match(html, /<title>UAT board<\/title>/);
  // Nothing loads or calls another origin: no URL with a scheme, no external
  // script, style or frame, and no channel but fetch.
  assert.doesNotMatch(html, /\b[a-z][a-z+.-]*:\/\//i);
  assert.doesNotMatch(html, /<(script|link|img|iframe)\b[^>]*\b(src|href)=/i);
  assert.doesNotMatch(html, /XMLHttpRequest|WebSocket|EventSource|sendBeacon|import\(/);
  const called = [...html.matchAll(/fetch\(([^)]*)\)/g)].map(([, argument]) => argument.trim());
  assert.ok(called.length > 0, 'the page reads the state');
  for (const argument of called) {
    const path = argument.match(/^'(\/api\/[a-z/-]+)'$/)?.[1];
    assert.ok(path, `the page fetches only a fixed board endpoint, not ${argument}`);
    const endpoint = await getJson(new URL(path, output.url));
    assert.equal(endpoint.status, 200, `${path} answers`);
  }
});

// A raw request, to set what fetch will not let a test set, such as Host.
function request(url, { method = 'GET', host } = {}) {
  const { hostname, port, pathname } = new URL(url);
  return new Promise((resolve, reject) => {
    const sent = http.request({ hostname, port, path: pathname, method, headers: host ? { host } : {} }, (response) => {
      let text = '';
      response.on('data', (chunk) => {
        text += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
    });
    sent.on('error', reject);
    sent.end();
  });
}

test('the board is read-only, answers only to its loopback address, and names what it refuses', async (t) => {
  const run = makeRun(t, [caseFile('a', { order: 1 })]);
  commitKit(run);
  const gh = fakeGh(run.root, []);
  const { output } = await startBoard(t, gh.env, '--cases-dir', run.casesDir);
  const state = new URL('/api/state', output.url);

  const posted = await request(state, { method: 'POST' });
  const unknown = await request(new URL('/api/start', output.url));
  const rebound = await request(state, { host: `uat.example:${state.port}` });

  assert.deepEqual([posted.status, posted.body.message], [405, 'the board is read-only: POST /api/state']);
  assert.deepEqual([unknown.status, unknown.body.message], [404, 'no /api/start on the board']);
  assert.deepEqual([rebound.status, rebound.body.message], [403, 'the board answers only on the loopback address']);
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
  const refused = spawnSync(process.execPath, [runScript, 'board', '--port', 'eighty'], { encoding: 'utf8', env: gh.env });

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
