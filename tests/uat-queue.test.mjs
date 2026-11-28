// The UAT queue, `run.mjs queue`, run as a process from a throwaway kit
// checkout whose main is pushed to a bare origin, against the fake `claude`
// and the fake `gh` on PATH. It checks what the queue leaves: its output, the
// run folders in UAT_TARGET, the worktree's and the checkout's git state, and
// the calls the fakes received.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { caseFile, fakeClaude, fakeGh, git, makeQueueKit } from './uat-fixtures.mjs';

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

test('the queue refuses to start while another unattended run is under way, naming it, and a run whose process died is not under way', async (t) => {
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
  assert.deepEqual(after.output.runs.map((run) => basename(run.folder)), [`${name}-2`]);
  assert.deepEqual(claude.sessions().map((call) => call.prompt), ['/a', '/a']);
});
