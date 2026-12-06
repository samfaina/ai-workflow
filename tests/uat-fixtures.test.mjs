// The shared fixtures of the UAT tests: the reader of the calls file a fake
// writes, where a read that lands while the fake is still writing a line
// returns the calls before it (#261); the fake claude's sign that a turn is
// waiting for its file; and the bound on a process a test starts (#311).

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { json, repoRoot } from './fixtures.mjs';
import { fakeClaude, jsonLinesOf, makeRun, startBounded, tempDir, until } from './uat-fixtures.mjs';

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

// A case session of the fake claude, run as `run.mjs auto` runs one, in `root`.
function caseSession(root, claude) {
  const plugin = join(root, 'plugin');
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), json({ name: 'kit-under-test' }));
  const settings = join(root, 'settings.json');
  writeFileSync(settings, '{}');
  const args = [
    join(repoRoot, 'tests', 'uat-fake-claude.mjs'),
    '-p',
    '--plugin-dir', plugin,
    '--settings', settings,
    '--mcp-config', join(root, 'mcp.json'),
    '--permission-prompts', 'host',
    '--permission-prompt-tool', 'mcp__uat__approve',
    '--output-format', 'stream-json',
    '--verbose',
  ];
  return startBounded(process.execPath, args, { cwd: root, env: claude.env, input: '/a' });
}

test('the fake claude shows a turn with waitFor as waiting once it has taken the turn, and ends it once the file exists', async (t) => {
  const root = tempDir(t);
  const go = join(root, 'go');
  const claude = fakeClaude({ root }, { turns: [{ text: 'Done.', waitFor: go }], judgements: [] });

  const session = caseSession(root, claude);
  await until(() => claude.waits().length === 1, 'the turn\'s wait');

  assert.equal(claude.sessions().length, 1);
  assert.deepEqual(claude.waits().map((wait) => wait.waitFor), [go]);
  writeFileSync(go, '');
  const ended = await session.exited;
  assert.equal(ended.status, 0, ended.stderr);
  assert.match(ended.stdout, /"result":"Done\."/);
});

test('the fake claude shows no wait for a turn without waitFor', async (t) => {
  const root = tempDir(t);
  const claude = fakeClaude({ root }, { turns: [{ text: 'Done.' }], judgements: [] });

  const ended = await caseSession(root, claude).exited;

  assert.equal(ended.status, 0, ended.stderr);
  assert.deepEqual(claude.waits(), []);
});

// Whether a process `pid` names is still running.
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

test('a process a test starts that outlives its limit is killed with every process it started, and the wait for it fails naming its command', async (t) => {
  const pidFile = join(tempDir(t), 'grandchild');
  // A process that starts one of its own, records its pid, and never ends.
  const forever = [
    "const { spawn } = require('node:child_process');",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "require('node:fs').writeFileSync(process.argv[1], String(grandchild.pid));",
    'setInterval(() => {}, 1000);',
  ].join(' ');

  const started = Date.now();
  const { exited } = startBounded(process.execPath, ['-e', forever, pidFile], { limit: 3000 });

  await assert.rejects(exited, (error) => {
    assert.match(error.message, /did not exit within 3 s/);
    assert.ok(error.message.includes(pidFile), `names the command: ${error.message}`);
    return true;
  });
  assert.ok(Date.now() - started < 30_000, 'fails at its limit, not at the end of the run');
  const grandchild = Number(readFileSync(pidFile, 'utf8'));
  await until(() => !alive(grandchild), 'the end of the process it started');
});

test('a run.mjs call a test blocks on that outlives its limit fails that test, naming its command line', (t) => {
  // A run.mjs whose init answers and whose every other command never ends.
  const script = join(tempDir(t), 'hanging-run.mjs');
  writeFileSync(script, "if (process.argv[2] === 'init') console.log('{}'); else setInterval(() => {}, 1000);\n");
  const run = makeRun(t, [], { script, limit: 3000 });

  const started = Date.now();
  assert.throws(
    () => run.cli('next'),
    (error) => {
      assert.match(error.message, /did not exit within 3 s/);
      assert.ok(error.message.includes(`${script} next --run ${run.runDir}`), `names the command: ${error.message}`);
      return true;
    },
  );
  assert.ok(Date.now() - started < 30_000, 'fails at its limit, not at the end of the run');
});

test('until waits for a check that answers through a promise', async () => {
  let checks = 0;
  await until(async () => (checks += 1) === 3, 'the third check');
  assert.equal(checks, 3);
});
