// The guard on the console windows of the UAT's processes (#340): each
// node:child_process call in the UAT scripts and in the UAT test doubles
// passes `windowsHide: true`. On Windows, a detached process has no console,
// so a console program it starts without that option (git, gh, a shell, pwsh,
// taskkill, node) gets a console of its own, which opens as a window on the
// desktop and stays there: a queue that runs overnight would leave hundreds.
// Text inside a string or a comment does not count.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { failingCalls, objectsWith, passesOption } from './child-process-calls.mjs';
import { repoRoot } from './fixtures.mjs';

// windowsHide set to true in a call's options.
const HIDES_WINDOW = String.raw`\bwindowsHide\s*:\s*true\b`;

// Each node:child_process call in the module `file` whose source is `source`
// that does not pass windowsHide: true, in its own options or through a
// constant whose object holds it, and each load of the module through
// require() or import(), which the guard cannot follow, as
// `<file>:<line>: <the line it is on>`.
function windowedCalls(file, source) {
  return failingCalls(file, source, ({ args }, code) => passesOption(args, HIDES_WINDOW, objectsWith(code, HIDES_WINDOW)));
}

// The UAT scripts, and the test doubles a UAT run starts in place of claude and gh.
function uatModules() {
  const scripts = readdirSync(join(repoRoot, '.claude', 'skills', 'uat', 'scripts'), { recursive: true })
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => `.claude/skills/uat/scripts/${name.replaceAll('\\', '/')}`);
  const doubles = readdirSync(join(repoRoot, 'tests'))
    .filter((name) => /^uat-fake-.*\.mjs$/.test(name))
    .map((name) => `tests/${name}`);
  return [...scripts, ...doubles];
}

test('every node:child_process call in the UAT scripts and the UAT test doubles passes windowsHide: true', () => {
  const files = uatModules();
  assert.ok(files.includes('.claude/skills/uat/scripts/run.mjs'), 'finds the UAT scripts');
  assert.ok(files.includes('tests/uat-fake-claude.mjs'), 'finds the UAT test doubles');

  const calls = files.flatMap((file) => windowedCalls(file, readFileSync(join(repoRoot, file), 'utf8')));

  assert.deepEqual(calls, [], 'a detached UAT run has no console, so each console program it starts without windowsHide: true opens a window that stays on the desktop: pass windowsHide: true');
});

test('the guard finds a call with no windowsHide: true, follows a constant of options passed whole or spread, and names each call', () => {
  const source = [
    "import { spawn, spawnSync as runSync } from 'node:child_process';",
    "export const hidden = () => runSync('git', ['status'], { encoding: 'utf8', windowsHide: true });",
    "export const shown = () => runSync('git', ['status'], { encoding: 'utf8' });",
    "export const unset = () => runSync('git', ['status'], { windowsHide: false });",
    "export const bare = () => spawn('x');",
    "export const nested = () => spawn('x', [], { env: { windowsHide: true } });",
    "// spawn('x', []);",
    "const script = \"spawn('x', [])\";",
    'const options = { cwd: \'.\', windowsHide: true };',
    'const loose = { cwd: \'.\' };',
    "export const whole = () => spawn('x', [], options);",
    "export const spread = () => spawn('x', { ...options, shell: true });",
    "export const other = () => spawn('x', [], loose);",
    "export const property = () => spawn('x', [], settings.options);",
  ].join('\n');

  assert.deepEqual(windowedCalls('f.mjs', source), [
    "f.mjs:3: export const shown = () => runSync('git', ['status'], { encoding: 'utf8' });",
    "f.mjs:4: export const unset = () => runSync('git', ['status'], { windowsHide: false });",
    "f.mjs:5: export const bare = () => spawn('x');",
    "f.mjs:6: export const nested = () => spawn('x', [], { env: { windowsHide: true } });",
    "f.mjs:13: export const other = () => spawn('x', [], loose);",
    "f.mjs:14: export const property = () => spawn('x', [], settings.options);",
  ]);
});

test('the guard follows a default and a namespace import of node:child_process, and flags a require of it', () => {
  const source = [
    "import cp, { execFile } from 'node:child_process';",
    "import * as childProcess from 'child_process';",
    "export const viaDefault = () => cp.execFileSync('git', []);",
    "export const viaNamespace = () => childProcess.spawn('x', [], { windowsHide: true });",
    "export const named = () => execFile('x', [], { timeout: 1 });",
    "const loaded = require('node:child_process');",
  ].join('\n');

  assert.deepEqual(windowedCalls('f.mjs', source).map((problem) => problem.split(': ')[0]), ['f.mjs:3', 'f.mjs:5', 'f.mjs:6']);
});

test('the guard follows a name a call of node:child_process is assigned to, and a constant of options only when each constant of that name holds windowsHide: true', () => {
  const source = [
    "import { spawnSync } from 'node:child_process';",
    'const run = spawnSync;',
    "export const aliased = () => run('git', []);",
    "export const aliasedHidden = () => run('git', [], { windowsHide: true });",
    'function first() {',
    "  const options = { windowsHide: true };",
    "  return spawnSync('git', [], options);",
    '}',
    'function second() {',
    "  const options = { cwd: '.' };",
    "  return spawnSync('git', [], options);",
    '}',
  ].join('\n');

  assert.deepEqual(windowedCalls('f.mjs', source).map((problem) => problem.split(': ')[0]), ['f.mjs:3', 'f.mjs:7', 'f.mjs:11']);
});
