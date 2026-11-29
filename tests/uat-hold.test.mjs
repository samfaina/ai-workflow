// The hold on UAT_TARGET, queue.json, as hold.mjs takes it and lets it go
// (#265). Each "process" here is a pid the test makes up, alive or not as
// the test says, so that a race between two of them is stepped through
// deterministically: one runs whole at a step of the other.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { tempDir } from './uat-fixtures.mjs';
import { takeHold } from '../.claude/skills/uat/scripts/hold.mjs';

const STALE = { pid: 101, startedAt: '2026-01-01T08:00:00.000Z' };
const recordOf = (file) => JSON.parse(readFileSync(file, 'utf8'));

// A UAT_TARGET whose queue.json holds `record`, and the processes the test
// says are alive.
function target(t, record) {
  const file = join(tempDir(t), 'queue.json');
  if (record) writeFileSync(file, JSON.stringify(record));
  const living = new Set();
  // Takes the hold as process `pid`, which is alive from then on.
  const take = (pid, options = {}) => {
    living.add(pid);
    return takeHold(file, { pid, now: () => Date.parse(`2026-01-01T09:00:0${pid % 10}.000Z`), isAlive: (other) => living.has(other), ...options });
  };
  return { file, living, take };
}

test('of two processes that both read a stale hold, one takes it over and the other is refused, and the winner\'s hold is left intact', (t) => {
  const { file, take } = target(t, STALE);
  let b;

  // B runs whole once A has read the stale hold, before A acts on it.
  const a = take(201, { onStep: (step) => step === 'read' && b === undefined && (b = take(202)) });

  assert.equal(b.held, true, 'B took the stale hold over');
  assert.equal(a.held, false, 'A is refused');
  assert.equal(a.holder?.pid, 202, 'A is told B holds UAT_TARGET');
  assert.equal(recordOf(file).pid, 202);
  assert.deepEqual(readdirSync(join(file, '..')), ['queue.json'], 'no claim or draft is left');
});

test('a process that reads a stale hold while another is taking it over is refused as at the same moment, and leaves the other to take it', (t) => {
  const { file, take } = target(t, STALE);
  let b;

  const a = take(201, { onStep: (step) => step === 'claimed' && b === undefined && (b = take(202)) });

  assert.equal(a.held, true);
  assert.equal(b.held, false);
  assert.equal(b.holder, null, 'refused as at the same moment: the stale hold is still there');
  assert.equal(recordOf(file).pid, 201);
});

test('a take-over cut short by the end of its process does not keep UAT_TARGET held: the next process takes it over', (t) => {
  const { file, living, take } = target(t, STALE);
  let b;

  // A ends once it has claimed the stale hold, as a crash would end it.
  take(201, {
    onStep: (step) => {
      if (step !== 'claimed' || b !== undefined) return;
      living.delete(201);
      b = take(202);
    },
  });

  assert.equal(b.held, true);
  assert.equal(recordOf(file).pid, 202);
});

test('letting go removes the hold while it names this process, and leaves the hold of another live process in place', (t) => {
  const { file, living, take } = target(t, null);

  const own = take(201);
  assert.equal(own.held, true);
  assert.equal(own.release(), true);
  assert.deepEqual(readdirSync(join(file, '..')), []);

  const replaced = take(202);
  // Another live process's hold took the place of 202's.
  const other = { pid: 203, startedAt: '2026-01-01T10:00:00.000Z' };
  living.add(other.pid);
  writeFileSync(file, JSON.stringify(other));
  assert.equal(replaced.release(), false);
  assert.deepEqual(recordOf(file), other);
});

test('a process that already holds UAT_TARGET, as the board does while it starts a queue, is refused a second hold, and its first is left in place', (t) => {
  const { file, take } = target(t, null);

  const first = take(201);
  const second = take(201);

  assert.equal(first.held, true);
  assert.equal(second.held, false);
  assert.equal(second.holder?.pid, 201);
  assert.deepEqual(recordOf(file), first.record);
  assert.equal(first.holds(), true);
});

test('a claim left by a process whose pid another process now has stops holding UAT_TARGET once it is older than a claim lasts', (t) => {
  const { file, living, take } = target(t, STALE);
  let b;

  // B comes five minutes after A claimed the stale hold, while A's pid still
  // names a live process, as it does once another process has it.
  take(201, {
    onStep: (step) => {
      if (step !== 'claimed' || b !== undefined) return;
      assert.ok(living.has(201));
      b = take(202, { now: () => Date.parse('2026-01-01T09:05:00.000Z') });
    },
  });

  assert.equal(b.held, true, 'B passed over the claim');
  assert.equal(recordOf(file).pid, 202);
});

test('a hold handed to a process is taken over while it still names the live process that handed it, and any other live hold is refused and left as it was', (t) => {
  const board = { pid: 301, startedAt: '2026-01-01T07:00:00.000Z' };
  const { file, living, take } = target(t, board);
  living.add(board.pid);

  const refused = take(401, { handed: { ...board, startedAt: '2026-01-01T06:00:00.000Z' } });
  assert.equal(refused.held, false);
  assert.equal(refused.holder?.pid, board.pid);
  assert.deepEqual(recordOf(file), board);

  const handed = take(402, { handed: board });
  assert.equal(handed.held, true);
  assert.equal(recordOf(file).pid, 402);
});
