// The UAT JSON record module, json-file.mjs, owns reading and writing the
// records of the /uat skill's scripts: state.json, the results, step.json,
// launch.json, queue.json and the rest. It writes each one whole, through a
// draft that then takes the record's name, so that a reader never finds it
// empty or half written (#258).

import assert from 'node:assert/strict';
import { linkSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

import { repoRoot } from './fixtures.mjs';
import { skillDir, tempDir } from './uat-fixtures.mjs';
import { readJsonOrNull, writeJson } from '../.claude/skills/uat/scripts/json-file.mjs';

test('writeJson over an existing record replaces its content, in two-space JSON with a trailing newline, and leaves no draft', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'state.json');
  writeFileSync(file, '{"old": true, "padding": "a much longer content than the new one"}\n');
  writeJson(file, { cases: ['a'], results: {} });
  assert.equal(readFileSync(file, 'utf8'), '{\n  "cases": [\n    "a"\n  ],\n  "results": {}\n}\n');
  assert.deepEqual(readdirSync(dir), ['state.json']);
});

test('the exclusive create of a record that is already there throws EEXIST, leaves the record as it was, and leaves no draft', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'queue.json');
  writeFileSync(file, '{"pid": 1}\n');
  assert.throws(() => writeJson(file, { pid: 2 }, { exclusive: true }), { code: 'EEXIST' });
  assert.equal(readFileSync(file, 'utf8'), '{"pid": 1}\n');
  assert.deepEqual(readdirSync(dir), ['queue.json']);
});

test('a draft an earlier write left behind, still a link to the record, is never written through', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'queue.json');
  writeFileSync(file, '{"pid": 1}\n');
  linkSync(file, `${file}.${process.pid}.draft`);
  assert.throws(() => writeJson(file, { pid: 2 }, { exclusive: true }), { code: 'EEXIST' });
  assert.equal(readFileSync(file, 'utf8'), '{"pid": 1}\n');
  assert.deepEqual(readdirSync(dir), ['queue.json']);
});

test('the exclusive create of a missing record writes it whole, and leaves no draft', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'queue.json');
  writeJson(file, { pid: 2, startedAt: '2026-01-01T09:00:00.000Z' }, { exclusive: true });
  assert.equal(readFileSync(file, 'utf8'), '{\n  "pid": 2,\n  "startedAt": "2026-01-01T09:00:00.000Z"\n}\n');
  assert.deepEqual(readdirSync(dir), ['queue.json']);
});

test('readJsonOrNull gives the record, or null when it is missing, empty or half written', (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'state.json');
  assert.equal(readJsonOrNull(file), null);
  writeFileSync(file, '');
  assert.equal(readJsonOrNull(file), null);
  writeFileSync(file, '{"cases": [');
  assert.equal(readJsonOrNull(file), null);
  writeJson(file, { cases: [] });
  assert.deepEqual(readJsonOrNull(file), { cases: [] });
});

// No other UAT script keeps a copy of these helpers or writes a record by
// itself: a copy is where a fix to one of them fails to reach (#177, #181,
// #186, #255). Append-only JSON-lines logs (appendFileSync) and files that
// are not JSON (writeFileSync of text) are not records, so they pass.
const scriptsDir = join(skillDir, 'scripts');
const checked = readdirSync(scriptsDir)
  .filter((name) => name.endsWith('.mjs') && name !== 'json-file.mjs')
  .map((name) => join(scriptsDir, name));

// A definition of one of the module's helpers, a writeFileSync with
// JSON.stringify in the same call, or a JSON.parse of a file read in place,
// which is readJson written out again. A parse of stdin, readFileSync(0),
// reads no record. It is matched against a script's whole text, so a call
// spread over several lines is found too.
const OWN_COPY =
  /\b(?:function\s+|(?:const|let|var)\s+)(?:writeJson|readJson|readJsonOrNull)\b|\bwriteFileSync\s*\([^;]*\bJSON\.stringify\b|\bJSON\.parse\s*\(\s*readFileSync\s*\((?!\s*0\s*[,)])/g;

// Each line of `text` that a copy of the helpers starts on, once, as its
// number and text.
const copiesInText = (text) => {
  const lines = text.split(/\r?\n/);
  const starts = new Set([...text.matchAll(OWN_COPY)].map((found) => text.slice(0, found.index).split('\n').length));
  return [...starts].map((line) => ({ line, text: lines[line - 1].trim() }));
};

// Each copy of the helpers in `file`, as `path:line: text`.
const copiesIn = (file) =>
  copiesInText(readFileSync(file, 'utf8')).map(({ line, text }) => `${relative(repoRoot, file).replaceAll('\\', '/')}:${line}: ${text}`);

test('outside json-file.mjs, no UAT script defines writeJson, readJson or readJsonOrNull, writes JSON with writeFileSync, or parses a file it reads in place', () => {
  assert.ok(checked.length > 5, 'the scripts are found');
  assert.deepEqual(checked.flatMap(copiesIn), [], 'read and write JSON records with the helpers of json-file.mjs');
});

test('the check finds a copy of the helpers, a writeFileSync of JSON and a parse of a file read in place, and passes over JSON-lines logs, text, stdin and the helpers in use', () => {
  for (const line of [
    'const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\\n`);',
    "const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));",
    'function readJsonOrNull(file) {',
    "writeFileSync(file, `${JSON.stringify({ pid: process.pid }, null, 2)}\\n`, { flag: 'wx' });",
    "  return JSON.parse(readFileSync(file, 'utf8'));",
    "existsSync(file) ? JSON.parse(readFileSync(join(stepDir, 'watch.json'), 'utf8')).shown : []",
  ])
    assert.equal(copiesInText(line).length, 1, line);
  for (const line of [
    'appendFileSync(log, `${JSON.stringify(entry)}\\n`);',
    "writeFileSync(file, `${body.join('\\n')}\\n`);",
    'writeFileSync(paths(runDir).summary, text);',
    "import { readJson, readJsonOrNull, writeJson } from './json-file.mjs';",
    'writeJson(join(stepDir, QUOTA_FILE), { before, after });',
    'const state = readJsonOrNull(stateFile);',
    'process.stdout.write(`${JSON.stringify(value, null, 2)}\\n`);',
    "const event = JSON.parse(readFileSync(0, 'utf8'));",
    'const value = JSON.parse(text.slice(start, end + 1));',
  ])
    assert.deepEqual(copiesInText(line), [], line);
});

test('the check finds a writeFileSync of JSON spread over several lines, on the line the call starts', () => {
  const script = "const a = 1;\nwriteFileSync(\n  file,\n  JSON.stringify(value),\n);\nwriteFileSync(file, text);\n";
  assert.deepEqual(copiesInText(script), [{ line: 2, text: 'writeFileSync(' }]);
  assert.deepEqual(copiesInText('writeFileSync(file, text);\nappendFileSync(log, JSON.stringify(entry));\n'), []);
});
