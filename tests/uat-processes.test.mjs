// What a UAT step or run leaves running (#336): stopProcessesUnder finds each
// process whose command line or executable lies under a folder, never the
// process doing the stopping or its ancestors, and stops it with its tree.
// These tests give it the process list and the kill, so no real process is
// listed or stopped; uat-auto and uat-run check it on real ones.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listProcesses, stopProcessesUnder } from '../.claude/skills/uat/scripts/processes.mjs';

const AT = new Date('2026-12-07T08:00:00.000Z');
const now = () => AT;
const REPO = 'C:\\runs\\r\\steps\\a\\repo';

// A Windows process list: the driver (10) under a terminal (1), and what a
// step's working copy, C:\runs\r\steps\a\repo, may have running.
const windowsList = [
  { pid: 1, ppid: 0, commandLine: 'pwsh.exe -NoLogo -WorkingDirectory "C:\\runs\\r\\steps\\a\\repo"', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
  { pid: 10, ppid: 1, commandLine: 'node run.mjs auto --run C:\\runs\\r\\steps\\a\\repo\\..\\..\\..', executable: 'C:\\Program Files\\nodejs\\node.exe' },
  { pid: 20, ppid: 1, commandLine: 'cmd /c npx tsx src/server.ts', executable: 'C:\\Windows\\System32\\cmd.exe' },
  { pid: 21, ppid: 20, commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\Runs\\R\\Steps\\A\\Repo\\node_modules\\tsx\\dist\\cli.mjs src/server.ts', executable: 'C:\\Program Files\\nodejs\\node.exe' },
  { pid: 22, ppid: 21, commandLine: 'node --require x src/server.ts', executable: 'C:\\Program Files\\nodejs\\node.exe' },
  { pid: 30, ppid: 1, commandLine: 'node C:/runs/r/steps/a/repo2/server.mjs', executable: 'C:\\Program Files\\nodejs\\node.exe' },
  { pid: 40, ppid: 1, commandLine: null, executable: 'c:\\runs\\r\\steps\\a\\repo\\bin\\app.exe' },
  { pid: 60, ppid: 1, commandLine: 'node --import file:///C:/runs/r/steps/a/repo/loader.mjs app.mjs', executable: null },
  { pid: 50, ppid: 1, commandLine: 'vim C:\\other\\runs\\r\\steps\\a\\repo\\x', executable: null },
];

// Each taskkill the stop runs, and an exit status by pid: 0 unless `gone`
// names it, as taskkill exits 128 for a process that has already exited.
function fakeTaskkill(gone = []) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return { status: gone.includes(Number(args[1])) ? 128 : 0 };
  };
  return { calls, run };
}

test('on Windows, a process whose command line or executable lies under the folder is stopped with its tree by taskkill, in any case, with either slash or as a file URL, and the driver, its ancestors and a folder that only shares the prefix are left alone', () => {
  const taskkill = fakeTaskkill();

  const stopped = stopProcessesUnder(REPO, { platform: 'win32', list: () => windowsList, run: taskkill.run, self: 10, now });

  assert.deepEqual(stopped, [
    { pid: 21, commandLine: windowsList[3].commandLine, executable: windowsList[3].executable, stoppedAt: AT.toISOString() },
    { pid: 22, commandLine: windowsList[4].commandLine, executable: windowsList[4].executable, stoppedAt: AT.toISOString() },
    { pid: 40, commandLine: null, executable: windowsList[6].executable, stoppedAt: AT.toISOString() },
    { pid: 60, commandLine: windowsList[7].commandLine, executable: null, stoppedAt: AT.toISOString() },
  ]);
  assert.deepEqual(taskkill.calls, [
    ['taskkill', '/PID', '21', '/T', '/F'],
    ['taskkill', '/PID', '22', '/T', '/F'],
    ['taskkill', '/PID', '40', '/T', '/F'],
    ['taskkill', '/PID', '60', '/T', '/F'],
  ]);
});

test('a process that exited before its taskkill is no error and is left out of what was stopped, unless the tree of a process stopped took it', () => {
  const taskkill = fakeTaskkill([21, 40]);

  const stopped = stopProcessesUnder(REPO, { platform: 'win32', list: () => windowsList, run: taskkill.run, self: 10, now });

  assert.deepEqual(stopped.map((entry) => entry.pid), [22, 60], '21 and 40 had exited; 22, which 21 started, is still stopped');
  assert.equal(taskkill.calls.length, 4);

  const treeKill = fakeTaskkill([22]);
  const withTree = stopProcessesUnder(REPO, { platform: 'win32', list: () => windowsList, run: treeKill.run, self: 10, now });
  assert.deepEqual(withTree.map((entry) => entry.pid), [21, 22, 40, 60], "22 was gone by its own taskkill because 21's tree took it");
});

test('elsewhere, each process under the folder and each of its descendants get a SIGKILL, the case of the path counts, a process already gone is no error, and the pids `exclude` names are spared', () => {
  // 6 only names a step folder under the run folder, and 9 names nothing but
  // was started by 8: both are stopped.
  const list = () => [
    { pid: 5, ppid: 1, commandLine: 'node /runs/r/run.mjs auto --run /runs/r', executable: '/usr/bin/node' },
    { pid: 6, ppid: 5, commandLine: 'claude -p --add-dir /runs/r/steps/a', executable: '/usr/bin/claude' },
    { pid: 7, ppid: 1, commandLine: 'sh -c npm start', executable: '/bin/sh' },
    { pid: 8, ppid: 7, commandLine: 'node /runs/r/steps/a/repo/server.js', executable: '/usr/bin/node' },
    { pid: 9, ppid: 8, commandLine: 'esbuild --service', executable: '/usr/lib/esbuild' },
    { pid: 11, ppid: 1, commandLine: 'node /Runs/R/steps/a/repo/server.js', executable: '/usr/bin/node' },
    { pid: 12, ppid: 1, commandLine: null, executable: '/runs/r/points/a/aw/bin/tool' },
  ];
  const signals = [];
  const signal = (pid, name) => {
    signals.push([pid, name]);
    if (pid === 12) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  };

  const stopped = stopProcessesUnder('/runs/r', { platform: 'linux', list, signal, self: 99, exclude: [5], now });

  assert.deepEqual(stopped.map((entry) => entry.pid), [6, 8, 9], '5 is spared, 11 names another case of the path, 12 had exited');
  assert.deepEqual(signals, [[6, 'SIGKILL'], [8, 'SIGKILL'], [9, 'SIGKILL'], [12, 'SIGKILL']]);
  assert.deepEqual(stopped[2], { pid: 9, commandLine: 'esbuild --service', executable: '/usr/lib/esbuild', stoppedAt: AT.toISOString() });
});

test('nothing under the folder stops nothing', () => {
  const taskkill = fakeTaskkill();
  assert.deepEqual(stopProcessesUnder('C:\\runs\\elsewhere', { platform: 'win32', list: () => windowsList, run: taskkill.run, self: 10, now }), []);
  assert.deepEqual(taskkill.calls, []);
});

test("the platform's own listing holds this process, with its parent and the command line that names this test file", () => {
  const listed = listProcesses().find((entry) => entry.pid === process.pid);

  assert.ok(listed, 'this process is listed');
  assert.equal(listed.ppid, process.ppid);
  assert.match(listed.commandLine, /uat-processes\.test\.mjs/);
});
