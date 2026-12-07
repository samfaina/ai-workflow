// The order of the UAT board's morning review (#283): grouped by run, the
// newest first, so that no case sits beside another run's, and within a run
// each case that needs a look before the clean passes. It is a pure function
// of the runs' results, so these tests give it runs and read the order.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { latestFirst, morningReview } from '../.claude/skills/uat/scripts/review.mjs';

// A case of a run as run.mjs gathers it: a clean pass unless `verdict`,
// `drift`, `resets`, an uncited criterion or a process its step left
// running says otherwise.
const entry = (run, id, { verdict = 'Pass', drift = 0, resets = 0, cited = true, leftRunning = [] } = {}) => ({
  run,
  case: id,
  verdict,
  drift,
  resets,
  criteria: [{ criterion: 'it says so', result: 'pass', evidence: 'x', cited }],
  leftRunning,
});

const server = { pid: 4242, commandLine: 'node node_modules/tsx/dist/cli.mjs src/server.ts', executable: 'node.exe', stoppedAt: '2026-11-30T22:00:00.000Z' };

const run = (name, createdAt, cases) => ({ run: name, folder: `/target/${name}`, createdAt, by: null, ref: null, cases: cases.map(([id, options]) => entry(name, id, options)) });

test('the review puts the newest run first, a run whose start cannot be read after the rest, and runs that started together by name', () => {
  const runs = [
    run('b-old', '2026-11-16T22:00:00.000Z', []),
    run('z-unread', 'not a date', []),
    run('c-new', '2026-11-30T21:00:00.000Z', []),
    run('a-unread', undefined, []),
    run('b-same', '2026-11-20T08:00:00.000Z', []),
    run('a-same', '2026-11-20T08:00:00.000Z', []),
  ];

  assert.deepEqual(latestFirst(runs).map((each) => each.run), ['c-new', 'a-same', 'b-same', 'b-old', 'a-unread', 'z-unread']);
  assert.deepEqual(morningReview(runs).map((each) => each.run), ['c-new', 'a-same', 'b-same', 'b-old', 'a-unread', 'z-unread']);
});

test('each run holds only its own cases: first each that needs a look, by its first reason, a process its step left running last of all, then each clean pass, each in its place in the run', () => {
  const review = morningReview([
    run('old', '2026-11-18T10:00:00.000Z', [['old-pass']]),
    run('new', '2026-11-30T21:00:00.000Z', [
      ['clean-1'],
      ['uncited', { cited: false }],
      ['reset', { resets: 1 }],
      ['clean-2'],
      ['drifted', { drift: 2, resets: 1 }],
      ['not-proven', { verdict: 'Not proven' }],
      ['failed', { verdict: 'Fail' }],
      ['left-server', { leftRunning: [server] }],
      ['failed-left-server', { verdict: 'Fail', cited: false, leftRunning: [server] }],
    ]),
  ]);

  assert.deepEqual(review.map(({ run: name, cases, entries }) => ({ run: name, cases, entries: entries.map((each) => [each.run, each.case, each.look]) })), [
    {
      run: 'new',
      cases: ['clean-1', 'uncited', 'reset', 'clean-2', 'drifted', 'not-proven', 'failed', 'left-server', 'failed-left-server'],
      entries: [
        ['new', 'not-proven', ['not-passed']],
        ['new', 'failed', ['not-passed']],
        ['new', 'failed-left-server', ['not-passed', 'uncited-evidence', 'left-running']],
        ['new', 'drifted', ['drift', 'reset']],
        ['new', 'reset', ['reset']],
        ['new', 'uncited', ['uncited-evidence']],
        ['new', 'left-server', ['left-running']],
        ['new', 'clean-1', []],
        ['new', 'clean-2', []],
      ],
    },
    { run: 'old', cases: ['old-pass'], entries: [['old', 'old-pass', []]] },
  ]);
});

test('the review keeps what it is given of each run, and the same runs give the same review', () => {
  const runs = [run('one', '2026-11-30T21:00:00.000Z', [['a'], ['b', { verdict: 'Fail' }]])];
  const [review] = morningReview(runs);

  assert.deepEqual({ ...review, entries: undefined }, { run: 'one', folder: '/target/one', createdAt: '2026-11-30T21:00:00.000Z', by: null, ref: null, cases: ['a', 'b'], entries: undefined });
  assert.deepEqual(morningReview(runs), morningReview(structuredClone(runs)));
  assert.deepEqual(runs[0].cases.map((each) => each.look), [undefined, undefined], 'the runs it is given are left as they were');
});
