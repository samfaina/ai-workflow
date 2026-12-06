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

import { repoRoot } from './fixtures.mjs';

// The names a file imports node:child_process by.
const CHILD_PROCESS_NAMES = ['node:child_process', 'child_process'];

// `source` with its comments blanked, and the text of each string, template
// and regular expression literal blanked too, except a string that is the
// name of node:child_process, so that an import of it stays. Every character
// keeps its place, so an index in it is one in `source`.
function codeOf(source) {
  let code = '';
  let i = 0;
  // For each template literal whose `${...}` the scan is in, the braces opened there.
  const templates = [];
  // The last character of code that is not blank, which tells a regular
  // expression from a division.
  let last = '';
  const keep = (end) => {
    code += source.slice(i, end);
    i = end;
  };
  const blank = (end) => {
    code += source.slice(i, end).replace(/[^\n]/g, ' ');
    i = end;
  };
  // The text of a template from `i` up to its end or its next `${`.
  const templateText = () => {
    let j = i;
    while (j < source.length && source[j] !== '`' && !(source[j] === '$' && source[j + 1] === '{')) j += source[j] === '\\' ? 2 : 1;
    blank(Math.min(j, source.length));
    if (source[i] === '`') keep(i + 1);
    else if (i < source.length) {
      keep(i + 2);
      templates.push(0);
    }
    last = '`';
  };
  const startsAnExpression = () => last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(?:return|typeof|case|do|else|in|of|void|delete|new|throw|yield|await)$/.test(code.trimEnd());
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      blank(end === -1 ? source.length : end);
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      blank(end === -1 ? source.length : end + 2);
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      if (CHILD_PROCESS_NAMES.includes(source.slice(i + 1, j))) keep(j + 1);
      else {
        keep(i + 1);
        blank(j);
        keep(Math.min(j + 1, source.length));
      }
      last = c;
    } else if (c === '`') {
      keep(i + 1);
      templateText();
    } else if (c === '/' && startsAnExpression()) {
      let j = i + 1;
      for (let inClass = false; j < source.length && source[j] !== '\n' && (inClass || source[j] !== '/'); j += source[j] === '\\' ? 2 : 1) {
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
      }
      keep(i + 1);
      blank(j);
      keep(Math.min(j + 1, source.length));
      last = ')';
    } else if (c === '}' && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      keep(i + 1);
      templateText();
    } else {
      if (templates.length > 0 && c === '{') templates[templates.length - 1] += 1;
      if (templates.length > 0 && c === '}') templates[templates.length - 1] -= 1;
      keep(i + 1);
      if (!/\s/.test(c)) last = c;
    }
  }
  return code;
}

// The place in `source` of what its code from codeOf holds at `index`, as
// `<file>:<line>: <that line>`.
function located(file, source, code, index) {
  const line = code.slice(0, index).split('\n').length;
  return `${file}:${line}: ${source.split('\n')[line - 1].trim()}`;
}

// The name of node:child_process as a string in code from codeOf, which keeps
// a string only when it is that whole name.
const CHILD_PROCESS = String.raw`['"](?:node:)?child_process['"]`;

// A load of node:child_process through require() or import().
const loadsChildProcess = () => new RegExp(String.raw`\b(?:require|import)\s*\(\s*${CHILD_PROCESS}\s*\)`, 'g');

// Each import of node:child_process in the test file `file` whose source is
// `source`, as `<file>:<line>: <the import>`.
function childProcessImports(file, source) {
  const code = codeOf(source);
  const imports = new RegExp(String.raw`\bfrom\s*${CHILD_PROCESS}|${loadsChildProcess().source}`, 'g');
  return [...code.matchAll(imports)].map((match) => located(file, source, code, match.index));
}

// The index just past the bracket that closes the one just before `open`.
function closing(code, open) {
  let depth = 1;
  let end = open;
  for (; end < code.length && depth > 0; end += 1) {
    if ('([{'.includes(code[end])) depth += 1;
    else if (')]}'.includes(code[end])) depth -= 1;
  }
  return end;
}

// Whether a call's arguments `args` pass an options object with a timeout of
// its own: one in an object nested in it does not count.
function passesTimeout(args) {
  const open = [];
  for (const [token] of args.matchAll(/[([{]|[)\]}]|\btimeout\s*(?=[:,}])/g)) {
    if ('([{'.includes(token)) open.push(token);
    else if (')]}'.includes(token)) open.pop();
    else if (open.length === 1 && open[0] === '{') return true;
  }
  return false;
}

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
  const code = codeOf(source);
  // How a call of the module reads: a name it imports, or a property of a default or namespace import.
  const callees = [];
  const imports = new RegExp(String.raw`\bimport\s+([\w$]+)?\s*,?\s*(?:\{([^}]*)\}|\*\s*as\s+([\w$]+))?\s*from\s*${CHILD_PROCESS}`, 'g');
  for (const [, defaultName, list = '', namespace] of code.matchAll(imports)) {
    for (const module of [defaultName, namespace]) if (module) callees.push(`${module.replaceAll('$', '\\$')}\\.[\\w$]+`);
    for (const name of list.split(',')) {
      const local = name.trim().split(/\s+as\s+/).at(-1);
      if (local) callees.push(local.replaceAll('$', '\\$'));
    }
  }
  const problems = [...code.matchAll(loadsChildProcess())].map((match) => match.index);
  const exempt = startBoundedBody(code);
  if (callees.length > 0) {
    for (const call of code.matchAll(new RegExp(String.raw`(?<![.\w$])(?:${callees.join('|')})\s*\(`, 'g'))) {
      const open = call.index + call[0].length;
      if (passesTimeout(code.slice(open, closing(code, open) - 1))) continue;
      if (exempt && call.index > exempt.start && call.index < exempt.end) continue;
      problems.push(call.index);
    }
  }
  return problems.sort((a, b) => a - b).map((index) => located(file, source, code, index));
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
