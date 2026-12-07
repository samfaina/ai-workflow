// The guard on the bound of every process a UAT test starts (#319): a UAT
// test file starts processes only through the UAT fixtures, and each
// node:child_process call there passes a timeout or is startBounded's own
// start, so that a hang fails its test in minutes and names its command line
// instead of holding the CI job until it gives up. Text inside a string, such
// as a script a test runs with `node -e`, does not count. The fake claude and
// the fake gh are out of its reach: they run inside a process tree a test
// already bounds.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { childProcessImports, closing, failingCalls, passesOption } from './child-process-calls.mjs';
import { repoRoot } from './fixtures.mjs';

// A timeout in a call's options, its value given or shorthand.
const TIMEOUT = String.raw`\btimeout\s*(?=[:,}])`;

// Where the body of the function startBounded in `code` starts and ends, or
// nothing when there is none.
function startBoundedBody(code) {
  const declared = /\bfunction\s+startBounded\s*\(/.exec(code);
  if (!declared) return null;
  const start = code.indexOf('{', closing(code, declared.index + declared[0].length));
  return { start, end: closing(code, start + 1) };
}

// Each node:child_process call in the fixtures module `file` whose source is
// `source` that passes no timeout and is not startBounded's own start, and
// each load of the module through require() or import(), which the guard
// cannot follow, as `<file>:<line>: <the line it is on>`.
function unboundedCalls(file, source) {
  return failingCalls(file, source, ({ index, args }, code) => {
    const exempt = startBoundedBody(code);
    return passesOption(args, TIMEOUT) || Boolean(exempt && index > exempt.start && index < exempt.end);
  });
}

test('no UAT test file imports node:child_process: each starts its processes through the UAT fixtures', () => {
  const files = readdirSync(join(repoRoot, 'tests')).filter((name) => /^uat.*\.test\.mjs$/.test(name));
  assert.ok(files.length > 0, 'finds the UAT test files');

  const imports = files.flatMap((name) => childProcessImports(`tests/${name}`, readFileSync(join(repoRoot, 'tests', name), 'utf8')));

  assert.deepEqual(imports, [], 'a UAT test file that imports node:child_process starts a process with no limit: start it through the UAT fixtures (runBounded, startBounded, git)');
});

test('every node:child_process call in the UAT fixtures passes a timeout or is startBounded\'s own start', () => {
  const file = 'tests/uat-fixtures.mjs';

  const calls = unboundedCalls(file, readFileSync(join(repoRoot, file), 'utf8'));

  assert.deepEqual(calls, [], 'a call with no limit holds a hung process until the CI job gives up: pass a timeout, or start it through startBounded');
});

test('the guard finds an import of node:child_process in a test file, in each form, and none in a string or a comment', () => {
  const source = [
    "import { spawnSync } from 'node:child_process';",
    'import { execFile } from "child_process";',
    "const cp = require('node:child_process');",
    "const later = await import('child_process');",
    "// import { spawn } from 'node:child_process';",
    "const script = \"const { spawn } = require('node:child_process');\";",
    "const template = `import { spawn } from 'node:child_process'; ${'x'}`;",
    "assert.match(text, /from 'node:child_process'/);",
  ].join('\n');

  assert.deepEqual(childProcessImports('t.test.mjs', source).map((problem) => problem.split(': ')[0]), ['t.test.mjs:1', 't.test.mjs:2', 't.test.mjs:3', 't.test.mjs:4']);
});

test('the guard finds a fixtures call with no timeout, outside startBounded, and names it', () => {
  const source = [
    "import { spawn, spawnSync as runSync } from 'node:child_process';",
    'export function bounded() {',
    "  return runSync('git', ['status'], { encoding: 'utf8', timeout: 1000 });",
    '}',
    'export function unbounded() {',
    "  return runSync('git', ['status'], { encoding: 'utf8' });",
    '}',
    'export function startBounded(command, args) {',
    '  return spawn(command, args);',
    '}',
    "export const afterIt = () => spawn('x', []);",
    'export function startLoose(command, args) {',
    "  const script = \"spawn('x')\";",
    '  return spawn(command, args, { env: { timeout_ms: 1 } });',
    '}',
  ].join('\n');

  assert.deepEqual(unboundedCalls('f.mjs', source), [
    "f.mjs:6: return runSync('git', ['status'], { encoding: 'utf8' });",
    "f.mjs:11: export const afterIt = () => spawn('x', []);",
    'f.mjs:14: return spawn(command, args, { env: { timeout_ms: 1 } });',
  ]);
});

test('the guard follows a default and a namespace import of node:child_process in the fixtures, counts only a timeout of the options themselves, and flags a require of it', () => {
  const source = [
    "import cp, { execFile } from 'node:child_process';",
    "import * as childProcess from 'child_process';",
    "export const nested = () => cp.spawnSync('x', [], { env: { timeout: 1 } });",
    "export const shorthand = (timeout) => execFile('x', [], { timeout });",
    "export const namespaced = () => childProcess.spawn('x', []);",
    "const loaded = require('node:child_process');",
  ].join('\n');

  assert.deepEqual(unboundedCalls('f.mjs', source).map((problem) => problem.split(': ')[0]), ['f.mjs:3', 'f.mjs:5', 'f.mjs:6']);
});
