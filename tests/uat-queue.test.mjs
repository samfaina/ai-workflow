// The UAT queue, `run.mjs queue`, run as a process from a throwaway kit
// checkout whose main is pushed to a bare origin, against the fake `claude`
// and the fake `gh` on PATH. It checks what the queue leaves: its output, the
// run folders in UAT_TARGET, the worktree's and the checkout's git state, and
// the calls the fakes received.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { caseFile, fakeClaude, fakeGh, git, injectedClock, makeQueueKit } from './uat-fixtures.mjs';

// The environment a queue runs in: the fake claude replaying `script`, the
// fake gh, and the kit's source and target.
function queueEnv(kit, script) {
  const claude = fakeClaude(kit, script);
  const gh = fakeGh(kit.root, [], claude.env);
  return { claude, gh, env: { ...gh.env, UAT_SOURCE: kit.source, UAT_TARGET: kit.target } };
}

// `run.mjs queue` from the kit checkout, as a process: its exit status, the
// JSON it printed, and all it printed, for a failure message.
function queue(kit, env, ...args) {
  const result = spawnSync(process.execPath, [kit.script, 'queue', ...args], { encoding: 'utf8', env });
  let output = null;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    // Left null: the test asserts on status and stdout instead.
  }
  return { status: result.status, output, report: `${result.stdout}${result.stderr}` };
}

test('the queue refuses to start without both quota thresholds, before it makes a worktree or a run folder', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { env } = queueEnv(kit, { turns: [], judgements: [] });
  delete env.UAT_MAX_FIVE_HOUR;
  delete env.UAT_MAX_WEEKLY;

  const neither = queue(kit, env);
  const weeklyOnly = queue(kit, env, '--max-five-hour', '90');

  assert.equal(neither.status, 1, neither.report);
  assert.match(neither.output.message, /queue needs a quota threshold for each window.*--max-five-hour <pct> or UAT_MAX_FIVE_HOUR, and --max-weekly <pct> or UAT_MAX_WEEKLY/);
  assert.equal(weeklyOnly.status, 1, weeklyOnly.report);
  assert.match(weeklyOnly.output.message, /pass --max-weekly <pct> or UAT_MAX_WEEKLY$/);
  assert.deepEqual(readdirSync(kit.target), []);
});

test('the queue takes its cut-off as a time of day, hh:mm, and any other is a usage error', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { env } = queueEnv(kit, { turns: [], judgements: [] });

  const refused = queue(kit, env, '--cut-off', '6am');

  assert.equal(refused.status, 2, refused.report);
  assert.match(refused.report, /queue --cut-off takes a time of day as hh:mm, such as 06:00, not 6am/);
  assert.deepEqual(readdirSync(kit.target), []);
});

const pass = { verdict: 'Pass', line: 'The skill did what the case asked.', judge: [], findings: [] };
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const valueOf = (call, flag) => call.args[call.args.indexOf(flag) + 1];
const sameFolder = (a, b) => realpathSync.native(a) === realpathSync.native(b);
// The git state a run must leave as it found it.
const gitState = (dir) => ({ head: git(dir, 'rev-parse', 'HEAD'), branch: git(dir, 'branch', '--show-current'), status: git(dir, 'status', '--porcelain') });

test('the queue runs every due batch in run order, each as an unattended run in a run folder of its own with its log, from its own worktree at origin/main, and leaves the checkout and the tracker untouched', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3, assisted: 'it reads the terminal' })]);
  // The checkout the queue is called from holds work that is not on origin/main.
  git(kit.dir, 'switch', '-q', '-c', 'feature');
  writeFileSync(join(kit.dir, '.claude', 'skills', 'uat', 'cases', 'a.json'), JSON.stringify(caseFile('a', { order: 1, command: '/a-from-feature' })));
  git(kit.dir, 'commit', '-q', '-am', 'a case on a branch');
  writeFileSync(join(kit.dir, 'wip.txt'), 'not committed\n');
  const before = gitState(kit.dir);
  const { claude, gh, env } = queueEnv(kit, { turns: [{ text: 'Done a.' }, { text: 'Done b.' }], judgements: [{ grade: pass }, { grade: pass }] });

  const result = queue(kit, env);

  assert.equal(result.status, 0, result.report);
  const { worktree, commit, runs } = result.output;
  assert.equal(result.output.status, 'done');
  assert.equal(commit, kit.originMain());
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/b']);
  for (const call of claude.sessions()) assert.ok(sameFolder(valueOf(call, '--plugin-dir'), worktree), 'the kit under test is the worktree');
  assert.ok(!sameFolder(worktree, kit.dir));
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), kit.originMain());

  assert.deepEqual(runs.map((run) => run.cases), [['a'], ['b']]);
  assert.deepEqual(runs.map((run) => basename(run.folder).replace(/^\d{8}-/, '')), ['a', 'b']);
  for (const run of runs) {
    assert.ok(sameFolder(dirname(run.folder), kit.target));
    assert.equal(readJson(join(run.folder, 'state.json')).results[run.cases[0]].verdict, 'Pass');
    assert.match(readFileSync(run.log, 'utf8'), /"status": "done"/);
    assert.ok(sameFolder(dirname(run.log), run.folder), 'the log is in the run folder');
    const { by, ref, commit: at } = readJson(join(run.folder, 'launch.json'));
    assert.deepEqual({ by, ref, at }, { by: 'queue', ref: 'main', at: kit.originMain() }, 'how and at what ref the run was started');
  }

  // The ledger changes accumulate in the worktree, for review.
  const ledger = readJson(join(worktree, '.claude', 'skills', 'uat', 'ledger.json'));
  assert.deepEqual(Object.keys(ledger), ['a', 'b']);
  assert.equal(git(worktree, 'branch', '--show-current'), result.output.branch);
  assert.deepEqual(gitState(kit.dir), before);
  assert.equal(existsSync(join(kit.dir, '.claude', 'skills', 'uat', 'ledger.json')), false);
  assert.deepEqual(gh.calls(), [], 'no gh call, so no tracker write');
});

test('the queue refuses to start while an unreviewed run exists, and starts once its ledger change is on origin/main, in a new run folder for a batch that ran that day', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done.' }, { text: 'Done again.' }], judgements: [{ grade: pass }, { grade: pass }] });
  const first = queue(kit, env);
  assert.equal(first.status, 0, first.report);
  const { worktree, runs: [{ folder }] } = first.output;

  const refused = queue(kit, env);

  assert.equal(refused.status, 1, refused.report);
  assert.match(refused.output.message, /unreviewed run/);
  assert.ok(refused.output.message.includes(folder), `names the run: ${refused.output.message}`);
  assert.equal(claude.sessions().length, 1, 'no case ran');

  // The review merges the ledger change into main, with a change to the case
  // that makes it due again.
  writeFileSync(join(worktree, '.claude', 'skills', 'uat', 'cases', 'a.json'), JSON.stringify(caseFile('a', { order: 1, command: '/a changed' })));
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '-m', 'the review of the run');
  git(worktree, 'push', '-q', 'origin', 'HEAD:main');

  const second = queue(kit, env);

  assert.equal(second.status, 0, second.report);
  assert.equal(second.output.commit, kit.originMain());
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/a changed']);
  assert.deepEqual(second.output.runs.map((run) => basename(run.folder)), [`${basename(folder)}-2`]);
});

test('the queue refuses a worktree folder that is not its worktree, and leaves the checkout above it untouched', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [], judgements: [] });
  // A UAT_TARGET inside the checkout, whose worktree folder is a plain one:
  // git run in it would act on the checkout.
  const target = join(kit.dir, 'uat-target');
  mkdirSync(join(target, 'worktree'), { recursive: true });
  writeFileSync(join(kit.dir, '.git', 'info', 'exclude'), 'uat-target/\n');
  const before = gitState(kit.dir);

  const refused = queue(kit, { ...env, UAT_TARGET: target });

  assert.equal(refused.status, 1, refused.report);
  assert.match(refused.output.message, /is not the queue's worktree/);
  assert.deepEqual(gitState(kit.dir), before);
  assert.deepEqual(claude.sessions(), []);
});

test('the queue refuses to start while another queue holds UAT_TARGET, and a hold whose process died holds nothing', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done.' }], judgements: [{ grade: pass }] });
  const hold = join(kit.target, 'queue.json');
  // A process that has exited, so its pid names no live process.
  const ended = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });

  writeFileSync(hold, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const refused = queue(kit, env);
  writeFileSync(hold, JSON.stringify({ pid: Number(ended.stdout), startedAt: new Date().toISOString() }));
  const started = queue(kit, env);

  assert.equal(refused.status, 1, refused.report);
  assert.match(refused.output.message, new RegExp(`another UAT queue is under way .*process ${process.pid}`));
  assert.equal(started.status, 0, started.report);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a']);
  assert.equal(existsSync(hold), false, 'the queue lets UAT_TARGET go when it ends');
});

test('a queue started with a hold handed to it takes UAT_TARGET over from the live process that handed it, before anything rewrites queue.json, and runs', async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const go = join(kit.root, 'go');
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done.', waitFor: go }], judgements: [{ grade: pass }] });
  const hold = join(kit.target, 'queue.json');
  // The test process stands in for the board that started the queue.
  const board = { pid: process.pid, startedAt: new Date().toISOString() };
  writeFileSync(hold, JSON.stringify(board));

  const child = spawn(process.execPath, [kit.script, 'queue'], { env: { ...env, UAT_HANDED_HOLD: JSON.stringify(board) }, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await until(() => claude.sessions().length === 1 || child.exitCode !== null, 'the case session of a');
  const during = readJson(hold);
  writeFileSync(go, '');

  assert.equal(await exited, 0);
  assert.equal(during.pid, child.pid, 'queue.json names the queue');
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a']);
  assert.equal(existsSync(hold), false, 'the queue lets UAT_TARGET go when it ends');
});

test('a queue started with a hold handed to it is refused while queue.json names another live process, and leaves that hold as it was', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [], judgements: [] });
  const hold = join(kit.target, 'queue.json');
  const other = JSON.stringify({ pid: process.pid, startedAt: '2026-01-01T09:00:00.000Z' });
  writeFileSync(hold, other);
  const handed = { pid: process.pid, startedAt: '2026-01-01T08:00:00.000Z' };

  const refused = queue(kit, { ...env, UAT_HANDED_HOLD: JSON.stringify(handed) });

  assert.equal(refused.status, 1, refused.report);
  assert.match(refused.output.message, new RegExp(`another UAT queue is under way .*process ${process.pid}`));
  assert.equal(readFileSync(hold, 'utf8'), other);
  assert.deepEqual(claude.sessions(), []);
});

// Only Windows refuses to replace a file another process has open, so only
// there can a test make the write of a take-over fail (#303).
const onlyOnWindows = { skip: process.platform !== 'win32' && 'only Windows refuses to replace a file another process has open' };

test('a take-over of a stale hold whose write Windows refuses, as while another process has queue.json open, ends in the queue\'s usual refusal, and leaves the hold as it was, with no claim or draft', onlyOnWindows, async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [], judgements: [] });
  const hold = join(kit.target, 'queue.json');
  // A process that has exited, so its pid names no live process.
  const ended = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const stale = JSON.stringify({ pid: Number(ended.stdout), startedAt: '2026-01-01T09:00:00.000Z' });
  writeFileSync(hold, stale);
  const lock = await openedElsewhere(t, hold);

  const refused = queue(kit, env);
  await lock.close();

  assert.equal(refused.status, 1, refused.report);
  assert.equal(refused.output?.status, 'refused', refused.report);
  assert.match(refused.output.message, /the write of the hold on .* was refused \((EPERM|EACCES|EBUSY)\)/);
  assert.equal(readFileSync(hold, 'utf8'), stale, 'the stale hold is left as it was');
  assert.deepEqual(readdirSync(kit.target), ['queue.json'], 'no claim or draft is left');
  assert.deepEqual(claude.sessions(), []);
});

// Has `file` open in another process, a PowerShell, which lets others read it
// but not replace or remove it, until `close()`, which resolves once that
// process has ended.
async function openedElsewhere(t, file) {
  const open = "$file = [IO.File]::Open($env:LOCKED, 'Open', 'Read', 'Read'); 'open'; [Console]::In.ReadToEnd() | Out-Null; $file.Close()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', open], { env: { ...process.env, LOCKED: file }, stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const close = () => {
    child.stdin.end();
    return exited;
  };
  t.after(close);
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    exited.then(() => reject(new Error(`PowerShell ended before it opened ${file}`)));
  });
  return { close };
}

// Resolves once `ready()` holds, checking every 50 ms for up to a minute.
async function until(ready, what) {
  for (const started = Date.now(); !ready(); await new Promise((resolve) => setTimeout(resolve, 50))) {
    if (Date.now() - started > 60_000) throw new Error(`timed out waiting for ${what}`);
  }
}

// Kills a process and every process it started, as a crash or a closed
// terminal would, and resolves once it has exited.
function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise((resolve) => child.once('exit', resolve));
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(-child.pid, 'SIGKILL');
  return exited;
}

test('the queue refuses to start while another unattended run is under way, naming it, and a run whose process died is not under way: the next queue resumes it', async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  // A file no one writes: the first run's case session lasts until it is killed.
  const never = join(kit.root, 'never');
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Held.', waitFor: never }, { text: 'Done.' }], judgements: [{ grade: pass }] });
  // On POSIX a group of its own, so that killTree reaches what it started.
  const held = spawn(process.execPath, [kit.script, 'queue'], { env, stdio: 'ignore', detached: process.platform !== 'win32' });
  let name;
  try {
    await until(() => claude.sessions().length === 1, 'the first run\'s case session');
    [name] = readdirSync(kit.target).filter((entry) => /^\d{8}-a$/.test(entry));

    const refused = queue(kit, env);

    assert.equal(refused.status, 1, refused.report);
    assert.match(refused.output.message, /another unattended run is under way/);
    assert.ok(refused.output.message.includes(join(kit.target, name)), `names the run: ${refused.output.message}`);
  } finally {
    // Before the temp folder goes, which the run's processes hold open.
    await killTree(held);
  }
  const after = queue(kit, env);

  assert.equal(after.status, 0, after.report);
  // Its step, left without a result, starts again from its restore point.
  assert.deepEqual(after.output.runs.map((run) => [basename(run.folder), run.resumed]), [[name, true]]);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/a']);
});

// `run.mjs queue` as a process that keeps running: resolves as `queue` does,
// once it exits.
function startQueue(kit, env, ...args) {
  const child = spawn(process.execPath, [kit.script, 'queue', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve) => {
    child.on('close', (status) => {
      let output = null;
      try {
        output = JSON.parse(stdout);
      } catch {
        // Left null: the test asserts on status and stdout instead.
      }
      resolve({ status, output, report: `${stdout}${stderr}` });
    });
  });
}

const prompts = (claude) => claude.sessions().map((call) => call.prompt);

test('past its cut-off the queue starts no new case and leaves the batch under way to resume, and the next queue resumes it first, not as an unreviewed run', async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } }), caseFile('c', { order: 3 })]);
  // The case session of a lasts until the test has moved the clock past the cut-off.
  const moved = join(kit.root, 'moved');
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done a.', waitFor: moved }, { text: 'Done b.' }, { text: 'Done c.' }], judgements: [{ grade: pass }, { grade: pass }, { grade: pass }] });
  const clock = injectedClock(kit, env);
  clock.set(new Date(2026, 0, 2, 1, 0));

  const night = startQueue(kit, clock.env, '--cut-off', '06:00');
  await until(() => claude.sessions().length === 1, 'the case session of a');
  clock.set(new Date(2026, 0, 2, 6, 1));
  writeFileSync(moved, '');
  const cut = await night;

  assert.equal(cut.status, 0, cut.report);
  assert.equal(cut.output.status, 'cut-off');
  assert.deepEqual(prompts(claude), ['/a'], 'b and c never start');
  const [{ folder, cases }] = cut.output.runs;
  assert.deepEqual(cases, ['a', 'b']);
  assert.deepEqual(Object.keys(readJson(join(folder, 'state.json')).results), ['a'], 'the batch is left under way');
  assert.equal(existsSync(join(folder, 'summary.md')), false, 'its report has not run');

  // Still past the cut-off: no case starts, and the batch stays as it was.
  const late = queue(kit, clock.env, '--cut-off', '06:00');

  assert.equal(late.status, 0, late.report);
  assert.equal(late.output.status, 'cut-off');
  assert.deepEqual(late.output.runs, []);
  assert.deepEqual(prompts(claude), ['/a']);

  // The next night resumes the batch from its restore point, then runs the next one.
  clock.set(new Date(2026, 0, 3, 1, 0));
  const next = queue(kit, clock.env, '--cut-off', '06:00');

  assert.equal(next.status, 0, next.report);
  assert.equal(next.output.status, 'done');
  assert.deepEqual(prompts(claude), ['/a', '/b', '/c']);
  assert.deepEqual(next.output.runs.map((run) => ({ folder: run.folder, cases: run.cases, resumed: run.resumed })), [
    { folder, cases: ['a', 'b'], resumed: true },
    { folder: next.output.runs[1].folder, cases: ['c'], resumed: false },
  ]);
  assert.deepEqual(readJson(join(folder, 'state.json')).results.b.verdict, 'Pass');
  assert.equal(existsSync(join(folder, 'summary.md')), true);
});

test('the cut-off is the occurrence of its time of day nearest to the start: a queue started at 07:00 with 06:00 starts nothing, and one started at 23:00 runs until the next morning', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 })]);
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done.' }], judgements: [{ grade: pass }] });
  const clock = injectedClock(kit, env);

  clock.set(new Date(2026, 0, 2, 7, 0));
  const morning = queue(kit, clock.env, '--cut-off', '06:00');
  clock.set(new Date(2026, 0, 2, 23, 0));
  const evening = queue(kit, clock.env, '--cut-off', '06:00');

  assert.equal(morning.status, 0, morning.report);
  assert.equal(morning.output.status, 'cut-off');
  assert.equal(evening.status, 0, evening.report);
  assert.equal(evening.output.status, 'done');
  assert.deepEqual(prompts(claude), ['/a']);
});

test('a stop request ends the queue after the current case, and is honoured once: the next queue resumes the batch it left', async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })]);
  const requested = join(kit.root, 'requested');
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done a.', waitFor: requested }, { text: 'Done b.' }], judgements: [{ grade: pass }, { grade: pass }] });
  const stopRequest = join(kit.target, 'stop-request.json');
  // A request left from an earlier queue stops no new one.
  writeFileSync(stopRequest, '{}');

  const running = startQueue(kit, env);
  await until(() => claude.sessions().length === 1, 'the case session of a');
  writeFileSync(stopRequest, JSON.stringify({ at: new Date().toISOString() }));
  writeFileSync(requested, '');
  const stopped = await running;

  assert.equal(stopped.status, 0, stopped.report);
  assert.equal(stopped.output.status, 'stop-requested');
  assert.deepEqual(prompts(claude), ['/a'], 'b never starts');
  const [{ folder }] = stopped.output.runs;
  assert.ok(stopped.output.message.includes(folder), `names the run left under way: ${stopped.output.message}`);
  assert.deepEqual(Object.keys(readJson(join(folder, 'state.json')).results), ['a']);
  assert.equal(existsSync(stopRequest), false, 'the request goes once honoured');

  const next = queue(kit, env);

  assert.equal(next.status, 0, next.report);
  assert.equal(next.output.status, 'done');
  assert.deepEqual(prompts(claude), ['/a', '/b']);
  assert.deepEqual(next.output.runs.map((run) => [run.folder, run.resumed]), [[folder, true]]);
});

test('a stop request ends a wait for the five-hour window before the next case, without waiting for it to reset', async (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })]);
  // Over the threshold of 90 the fakes set, for an hour.
  const overFiveHour = { five_hour: { utilization: 0.95, resetsIn: 3600 } };
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done a.', rateLimit: overFiveHour }, { text: 'Done b.' }], judgements: [{ grade: pass }, { grade: pass }] });

  const running = startQueue(kit, env);
  const log = () => {
    const [name] = readdirSync(kit.target).filter((entry) => /^\d{8}-a$/.test(entry));
    return name && existsSync(join(kit.target, name, 'run.log')) ? readFileSync(join(kit.target, name, 'run.log'), 'utf8') : '';
  };
  await until(() => /waiting until .* before case b/.test(log()), 'the wait before b');
  writeFileSync(join(kit.target, 'stop-request.json'), '{}');
  const stopped = await running;

  assert.equal(stopped.status, 0, stopped.report);
  assert.equal(stopped.output.status, 'stop-requested');
  assert.deepEqual(prompts(claude), ['/a']);
});

const fail ={ verdict: 'Fail', line: 'The skill skipped a step.', judge: [], findings: [] };

// The review of the queue's runs: what the worktree holds, with `change`,
// committed there and merged into main.
function review(worktree, change = () => {}) {
  change();
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-q', '--allow-empty', '-m', 'the review of the runs');
  git(worktree, 'push', '-q', 'origin', 'HEAD:main');
}

// `run.mjs` with `args`, from the kit checkout: its exit status and its JSON.
function runMjs(kit, env, ...args) {
  const result = spawnSync(process.execPath, [kit.script, ...args], { encoding: 'utf8', env });
  return { status: result.status, output: JSON.parse(result.stdout || 'null'), report: `${result.stdout}${result.stderr}` };
}

const passedOver = (result) => result.output.passedOver.map(({ cases, reason }) => ({ cases, reason }));

test('the queue passes over a batch whose last run did not pass, and names it with why, until it is retried or one of its cases changes, but not after a commit to main alone', (t) => {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('c', { order: 2, assisted: 'it reads the terminal' })]);
  const { claude, env } = queueEnv(kit, {
    turns: [{ text: 'Done a.' }, { text: 'Done a again.' }, { text: 'Done a changed.' }],
    judgements: [{ grade: fail }, { grade: fail }, { grade: pass }],
  });
  const first = queue(kit, env);
  assert.equal(first.status, 0, first.report);
  const { worktree, runs: [{ folder }] } = first.output;
  assert.deepEqual(passedOver(first), [{ cases: ['c'], reason: 'assisted' }]);
  review(worktree);

  const failed = queue(kit, env);

  assert.equal(failed.status, 0, failed.report);
  assert.deepEqual(failed.output.runs, []);
  assert.deepEqual(passedOver(failed), [{ cases: ['a'], reason: 'failed' }, { cases: ['c'], reason: 'assisted' }]);
  const [why] = failed.output.passedOver;
  assert.equal(why.lastRun.date, readJson(join(folder, 'state.json')).createdAt);
  assert.ok(why.why.includes(`retry --run ${folder}`), `says how to retry it: ${why.why}`);
  assert.match(failed.output.passedOver[1].why, /it reads the terminal/);

  // A commit to main alone does not make it eligible.
  review(worktree, () => writeFileSync(join(worktree, 'notes.md'), 'a fix elsewhere\n'));
  const moved = queue(kit, env);

  assert.equal(moved.status, 0, moved.report);
  assert.deepEqual(moved.output.runs, []);
  assert.deepEqual(passedOver(moved), [{ cases: ['a'], reason: 'failed' }, { cases: ['c'], reason: 'assisted' }]);

  // A retry does, once: its run fails again, and that failure waits for a retry of its own.
  const retried = runMjs(kit, env, 'retry', '--run', folder);
  assert.equal(retried.status, 0, retried.report);
  const again = queue(kit, env);

  assert.equal(again.status, 0, again.report);
  assert.deepEqual(again.output.runs.map((run) => run.cases), [['a']]);
  assert.deepEqual(passedOver(again), [{ cases: ['c'], reason: 'assisted' }]);
  review(worktree);
  assert.deepEqual(passedOver(queue(kit, env)), [{ cases: ['a'], reason: 'failed' }, { cases: ['c'], reason: 'assisted' }]);

  // So does a change to the fingerprint of one of its cases.
  review(worktree, () => writeFileSync(join(worktree, '.claude', 'skills', 'uat', 'cases', 'a.json'), JSON.stringify(caseFile('a', { order: 1, command: '/a changed' }))));
  const changed = queue(kit, env);

  assert.equal(changed.status, 0, changed.report);
  assert.deepEqual(changed.output.runs.map((run) => run.cases), [['a']]);
  assert.deepEqual(prompts(claude), ['/a', '/a', '/a changed']);
});

// A queue's run of the batch a, b whose process died after its last case,
// before its report: its summary is gone, as if report never ran, and so is
// the ledger change that report left in the worktree.
function crashedBeforeReport(t) {
  const kit = makeQueueKit(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: { case: 'a' } })]);
  // A third turn, for a test that runs a again.
  const { claude, env } = queueEnv(kit, { turns: [{ text: 'Done a.' }, { text: 'Done b.' }, { text: 'Done a again.' }], judgements: [{ grade: pass }, { grade: pass }, { grade: pass }] });
  const first = queue(kit, env);
  assert.equal(first.status, 0, first.report);
  const { worktree, runs: [{ folder }] } = first.output;
  rmSync(join(folder, 'summary.md'));
  git(worktree, 'checkout', '-q', '--', '.');
  git(worktree, 'clean', '-q', '-f', '--', '.');
  return { kit, claude, env, worktree, folder };
}

test('a run that crashed after its last case, before its report, is resumed, and only its report runs', (t) => {
  const { kit, claude, env, folder } = crashedBeforeReport(t);

  const next = queue(kit, env);

  assert.equal(next.status, 0, next.report);
  assert.deepEqual(next.output.runs.map((run) => [run.folder, run.resumed]), [[folder, true]]);
  assert.deepEqual(prompts(claude), ['/a', '/b'], 'no case runs again');
  assert.equal(existsSync(join(folder, 'summary.md')), true);
});

test('a run cut short that holds a case main no longer holds is passed over, named with why, and blocks no batch', (t) => {
  const { kit, env, worktree, folder } = crashedBeforeReport(t);
  review(worktree, () => rmSync(join(worktree, '.claude', 'skills', 'uat', 'cases', 'b.json')));

  const next = queue(kit, env);

  assert.equal(next.status, 0, next.report);
  assert.equal(next.output.status, 'done');
  assert.deepEqual(next.output.runs.map((run) => run.cases), [['a']], 'a, which has no pass on main, runs in a run folder of its own');
  assert.notEqual(next.output.runs[0].folder, folder);
  assert.deepEqual(passedOver(next), [{ cases: ['a', 'b'], reason: 'cases-gone' }]);
  assert.ok(next.output.passedOver[0].why.includes(folder), next.output.passedOver[0].why);
});
