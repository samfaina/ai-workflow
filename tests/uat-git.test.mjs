// The UAT git module, git.mjs, runs `git -C <dir> <args>` for every UAT
// script, with the options each such call needs set in one place: UTF-8
// output and no console window (#340, #341).

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { childProcessCalls, codeOf, located } from './child-process-calls.mjs';
import { repoRoot } from './fixtures.mjs';
import { git as fixtureGit, skillDir, tempDir } from './uat-fixtures.mjs';
import { fetchRef, git, gitOutput, gitResult, tryGit } from '../.claude/skills/uat/scripts/git.mjs';
import { Refused } from '../.claude/skills/uat/scripts/refused.mjs';

// A repo with one commit whose working tree holds one changed file.
function repo(t) {
  const dir = tempDir(t);
  fixtureGit(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  fixtureGit(dir, 'add', 'a.txt');
  fixtureGit(dir, 'commit', '-q', '-m', 'first');
  writeFileSync(join(dir, 'a.txt'), 'two\n');
  return dir;
}

test('git gives the trimmed output of git -C, and gitOutput the output as git prints it', (t) => {
  const dir = repo(t);
  assert.equal(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(gitOutput(dir, ['status', '--porcelain']), ' M a.txt\n');
});

test('git and gitOutput throw a refusal that names the command, the folder and what git said', (t) => {
  const dir = repo(t);
  for (const run of [git, gitOutput]) {
    assert.throws(
      () => run(dir, ['rev-parse', '--verify', 'nosuch']),
      (error) => error instanceof Refused && error.message.startsWith(`git rev-parse --verify nosuch failed in ${dir}: `) && /fatal/.test(error.message),
    );
  }
});

// Runs `body` with a PATH on which git cannot be found, so that git cannot
// start, and gives the PATH back after it.
function withoutGit(body) {
  const path = process.env.PATH;
  process.env.PATH = '';
  try {
    return body();
  } finally {
    process.env.PATH = path;
  }
}

test('with git unable to start, git and gitOutput throw a refusal that names the command, the folder and why git did not start', (t) => {
  const dir = repo(t);
  for (const run of [git, gitOutput]) {
    assert.throws(
      () => withoutGit(() => run(dir, ['rev-parse', 'HEAD'])),
      (error) => error instanceof Refused && error.message === `git rev-parse HEAD failed in ${dir}: git did not start: spawnSync git ENOENT`,
    );
  }
});

test('tryGit gives the trimmed output, or null when git fails', (t) => {
  const dir = repo(t);
  assert.equal(tryGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.equal(tryGit(dir, ['rev-parse', '--verify', 'nosuch']), null);
});

test('with git unable to start, tryGit gives null', (t) => {
  const dir = repo(t);
  assert.equal(withoutGit(() => tryGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])), null);
});

// A repo as `repo` makes it, with an origin, a bare repo, that holds its main.
function repoWithOrigin(t) {
  const dir = repo(t);
  const origin = tempDir(t);
  fixtureGit(origin, 'init', '-q', '--bare', '-b', 'main');
  fixtureGit(dir, 'remote', 'add', 'origin', origin);
  fixtureGit(dir, 'push', '-q', 'origin', 'main');
  return dir;
}

test('fetchRef gives the commit of a ref on origin, and refuses a ref origin has not', (t) => {
  const dir = repoWithOrigin(t);
  assert.equal(fetchRef(dir, 'main'), fixtureGit(dir, 'rev-parse', 'main'));
  assert.throws(
    () => fetchRef(dir, 'nowhere'),
    (error) => error instanceof Refused && error.message.startsWith('origin has no ref nowhere, so no run started: push it there first ('),
  );
});

test('with git unable to start, fetchRef refuses with why git did not start, not that origin has no such ref', (t) => {
  const dir = repoWithOrigin(t);
  assert.throws(
    () => withoutGit(() => fetchRef(dir, 'main')),
    (error) => error instanceof Refused && error.message === `git fetch -q origin main failed in ${dir}: git did not start: spawnSync git ENOENT`,
  );
});

test('gitResult gives the whole result, in UTF-8, and adds the environment variables it is given to the process\'s own', (t) => {
  const dir = repo(t);
  const failed = gitResult(dir, ['rev-parse', '--verify', 'nosuch']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /fatal/);
  const ident = gitResult(dir, ['var', 'GIT_AUTHOR_IDENT'], { GIT_AUTHOR_NAME: 'Ünï Côdé', GIT_AUTHOR_EMAIL: 'u@example.invalid' });
  assert.equal(ident.status, 0);
  assert.match(ident.stdout, /^Ünï Côdé <u@example\.invalid> \d+ [+-]\d{4}\n$/);
  assert.equal(gitResult(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, 'main\n', 'without env, the output as git prints it');
});

test('git passes the environment variables it is given on to gitResult', (t) => {
  const dir = repo(t);
  assert.match(git(dir, ['var', 'GIT_COMMITTER_IDENT'], { GIT_COMMITTER_NAME: 'Q', GIT_COMMITTER_EMAIL: 'q@example.invalid' }), /^Q <q@example\.invalid> /);
});

// No UAT script but git.mjs runs `git -C <dir>` through a synchronous
// node:child_process call of its own: each copy of the call restates its
// options, which is where a fix to them fails to reach (#340). The review
// step's bounded fetch, an asynchronous spawn with a timeout of its own, is
// not such a call.
const ASYNC_CALLS = new Set(['spawn', 'execFile', 'exec', 'fork']);

// Each synchronous node:child_process call in the module `file` whose source
// is `source` that runs `git -C`, as `<file>:<line>: <the line it is on>`.
function ownGitCalls(file, source) {
  const code = codeOf(source);
  const { calls } = childProcessCalls(code);
  return calls
    .filter(({ index, name, args }) => {
      const open = code.indexOf('(', index) + 1;
      const runsGitIn = /^\s*(['"`])git\1\s*,\s*\[\s*(['"`])-C\2/.test(source.slice(open, open + args.length));
      return runsGitIn && !ASYNC_CALLS.has(name);
    })
    .map(({ index }) => located(file, source, code, index));
}

const scripts = readdirSync(join(skillDir, 'scripts'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => `.claude/skills/uat/scripts/${name}`);
const callsIn = (file) => ownGitCalls(file, readFileSync(join(repoRoot, file), 'utf8'));

test('outside git.mjs, no UAT script runs git -C through a synchronous node:child_process call of its own', () => {
  assert.equal(callsIn('.claude/skills/uat/scripts/git.mjs').length, 1, 'finds the one call of git.mjs');
  const others = scripts.filter((file) => !file.endsWith('/git.mjs'));
  assert.ok(others.includes('.claude/skills/uat/scripts/run.mjs'), 'finds the UAT scripts');
  assert.deepEqual(others.flatMap(callsIn), [], 'run git -C <dir> through the helpers of git.mjs');
});

test('the guard finds a synchronous git -C call, through an alias or a namespace too, and passes over git without -C, an asynchronous spawn and text', () => {
  const source = [
    "import * as cp from 'node:child_process';",
    "import { spawn, spawnSync, execFileSync as runSync } from 'node:child_process';",
    "export const a = (dir) => spawnSync('git', ['-C', dir, 'status'], { encoding: 'utf8', windowsHide: true });",
    'export const b = (dir) => runSync("git", ["-C", dir, "status"]);',
    "export const c = (dir) => cp.spawnSync('git', [\n  '-C', dir]);",
    "export const d = () => spawnSync('git', ['status'], { windowsHide: true });",
    "export const e = (dir) => spawn('git', ['-C', dir, 'fetch'], { windowsHide: true, timeout: 1000 });",
    "// spawnSync('git', ['-C', dir])",
    "export const f = \"spawnSync('git', ['-C', dir])\";",
    "export const g = (dir) => spawnSync('gh', ['-C', dir], { windowsHide: true });",
    'const later = spawn;',
    "export const h = (dir) => later('git', ['-C', dir, 'fetch'], { windowsHide: true, timeout: 1000 });",
    'const now = spawnSync;',
    "export const i = (dir) => now('git', ['-C', dir, 'status']);",
  ].join('\n');
  assert.deepEqual(ownGitCalls('f.mjs', source), [
    "f.mjs:3: export const a = (dir) => spawnSync('git', ['-C', dir, 'status'], { encoding: 'utf8', windowsHide: true });",
    'f.mjs:4: export const b = (dir) => runSync("git", ["-C", dir, "status"]);',
    "f.mjs:5: export const c = (dir) => cp.spawnSync('git', [",
    "f.mjs:15: export const i = (dir) => now('git', ['-C', dir, 'status']);",
  ]);
});
