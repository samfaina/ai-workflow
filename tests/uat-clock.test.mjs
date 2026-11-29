// The UAT clock module, clock.mjs, is the only UAT code that reads the system
// clock: every other read of the time it is, in the /uat skill's scripts and
// in the fake `claude`, goes through its now(), so that a test that sets
// UAT_CLOCK sees only times it chose (#259). The board's page runs in the
// browser and only shows times, so it is not checked.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

import { repoRoot } from './fixtures.mjs';
import { skillDir } from './uat-fixtures.mjs';

const scriptsDir = join(skillDir, 'scripts');
const checked = [
  ...readdirSync(scriptsDir)
    .filter((name) => name.endsWith('.mjs') && name !== 'clock.mjs')
    .map((name) => join(scriptsDir, name)),
  join(repoRoot, 'tests', 'uat-fake-claude.mjs'),
];

// A read of the system clock: Date.now(), or new Date with no argument. A
// `new Date(x)` reads no clock: it gives a time already read.
const CLOCK_READ = /\bDate\.now\s*\(|\bnew\s+Date\s*(?:\(\s*\)|(?![\s(]))/;

// Each line of `file` that reads the system clock, as `path:line: text`.
const clockReadsIn = (file) =>
  readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .flatMap((text, index) => (CLOCK_READ.test(text) ? [`${relative(repoRoot, file).replaceAll('\\', '/')}:${index + 1}: ${text.trim()}`] : []));

test('outside clock.mjs, no UAT script and not the fake claude reads the system clock: each reads the time through now()', () => {
  assert.ok(checked.length > 5, 'the scripts are found');
  assert.deepEqual(checked.flatMap(clockReadsIn), [], 'read the time with now() from clock.mjs');
});

test('the check finds Date.now() and new Date() with no argument, and passes over new Date with one', () => {
  for (const line of ['const t = Date.now();', 'at: new Date().toISOString()', 'new Date( )', 'const d = new Date;']) assert.match(line, CLOCK_READ, line);
  for (const line of ['new Date(now()).toISOString()', 'new Date(day.getFullYear(), 0, 1)', 'Date.parse(at)', 'new Date(\n']) assert.doesNotMatch(line, CLOCK_READ, line);
});
