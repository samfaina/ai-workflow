// The shared reader of the calls file a fake writes: a read that lands while
// the fake is still writing a line returns the calls before it (#261).

import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { jsonLinesOf, tempDir } from './uat-fixtures.mjs';

test('a read of a calls file returns no calls before the fake\'s first call', (t) => {
  assert.deepEqual(jsonLinesOf(join(tempDir(t), 'calls.jsonl')), []);
});

test('a read of a calls file leaves out a last line the fake is still writing, and a later read has it', (t) => {
  const file = join(tempDir(t), 'calls.jsonl');
  writeFileSync(file, '{"args":["first"]}\n{"args":["sec');
  assert.deepEqual(jsonLinesOf(file), [{ args: ['first'] }]);

  appendFileSync(file, 'ond"]}\n');
  assert.deepEqual(jsonLinesOf(file), [{ args: ['first'] }, { args: ['second'] }]);
});

test('a read of a calls file throws on a whole line that is not JSON', (t) => {
  const file = join(tempDir(t), 'calls.jsonl');
  writeFileSync(file, '{"args":["first"]}\n{"args": not json}\n');
  assert.throws(() => jsonLinesOf(file), SyntaxError);
});
