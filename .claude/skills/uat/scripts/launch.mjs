// Launches an unattended run: `auto` of a run.mjs, as a process whose output
// goes to the log in its run folder, with the record of how it was started
// and the process that holds it. The UAT queue waits for each run it launches
// (launchAuto). The UAT board runs this file as a detached process of its own,
// with the launch as its one argument, in JSON, so that the run outlives the
// board and still records when it ended:
//
//   node launch.mjs '{"script", "cwd", "folder", "args", "by", "ref", "commit"}'

import { spawn } from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// What a launched run keeps in its run folder: how it was started, and its log.
export const LAUNCH_FILE = 'launch.json';
export const LOG_FILE = 'run.log';

const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

export const launchScript = fileURLToPath(import.meta.url);

// Runs `auto` from `script` in the run folder `folder`, as a process whose
// output goes to the folder's log, and resolves with its exit code. The folder
// records how the run was started (`by`, at `ref`, which is `commit`) and the
// process that holds it, and once it exits, when and how.
export function launchAuto({ script, cwd, folder, args, by, ref, commit }) {
  const log = openSync(join(folder, LOG_FILE), 'a');
  const child = spawn(process.execPath, [script, 'auto', '--run', folder, ...args], { cwd, stdio: ['ignore', log, log], windowsHide: true });
  const launchFile = join(folder, LAUNCH_FILE);
  const launched = { by, ref, commit, pid: child.pid, startedAt: new Date().toISOString() };
  writeJson(launchFile, launched);
  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = (exit) => {
      if (settled) return;
      settled = true;
      closeSync(log);
      writeJson(launchFile, { ...launched, endedAt: new Date().toISOString(), exit });
      resolvePromise(exit);
    };
    child.on('error', () => settle(1));
    child.on('close', (code) => settle(code ?? 1));
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await launchAuto(JSON.parse(process.argv[2]));
}
