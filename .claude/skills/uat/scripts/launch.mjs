// Launches an unattended run: `auto` of a run.mjs, as a process whose output
// goes to the log in its run folder, with the record of how it was started
// and the process that holds it. The UAT queue waits for each run it launches
// (launchAuto). The UAT board runs this file as a detached process of its own,
// with the launch as its one argument, in JSON, so that the run outlives the
// board and still records when it ended:
//
//   node launch.mjs '{"script", "cwd", "folder", "args", "how": {"by", "ref", "commit"}}'
//
// It also reads a run's log for the board, a part at a time (readLog).

import { spawn } from 'node:child_process';
import { closeSync, linkSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { now } from './clock.mjs';

// What a launched run keeps in its run folder: how it was started, and its log.
export const LAUNCH_FILE = 'launch.json';
export const LOG_FILE = 'run.log';

// This file, for the board to run.
export const launchScript = fileURLToPath(import.meta.url);

// The launch record of a run started as `how` says, `{ by, ref, commit }`: by
// the board or the queue, at a ref, which is that commit, and held by the
// process `pid`.
export const launchRecord = ({ by, ref, commit }, pid) => ({ by, ref, commit, pid, startedAt: new Date(now()).toISOString() });

const recordText = (record) => `${JSON.stringify(record, null, 2)}\n`;

// Writes `record` to `file` whole, so that a reader never finds it empty or
// half written, as one that reads while the file is being written does on
// Linux: it is written to a draft of its own, which then takes `file`'s name.
// With `exclusive`, it is refused with EEXIST when `file` is already there.
export function writeRecord(file, record, { exclusive = false } = {}) {
  const draft = `${file}.${process.pid}.draft`;
  writeFileSync(draft, recordText(record));
  try {
    if (exclusive) linkSync(draft, file);
    else replaceFile(draft, file);
  } finally {
    rmSync(draft, { force: true });
  }
}

// Renames `from` over `to`. On Windows the rename is refused for a moment
// while another process has `to` open, so it is tried again.
function replaceFile(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 50) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

// Runs `auto` from `script` in the run folder `folder`, as a process whose
// output goes to the folder's log, and resolves with its exit code. The folder
// records how the run was started, `how`, and the process that holds it, and
// once it exits, when and how.
export function launchAuto({ script, cwd, folder, args, how }) {
  const log = openSync(join(folder, LOG_FILE), 'a');
  const child = spawn(process.execPath, [script, 'auto', '--run', folder, ...args], { cwd, stdio: ['ignore', log, log], windowsHide: true });
  const launchFile = join(folder, LAUNCH_FILE);
  const launched = launchRecord(how, child.pid);
  writeRecord(launchFile, launched);
  return new Promise((resolvePromise) => {
    let settled = false;
    const settle = (exit) => {
      if (settled) return;
      settled = true;
      closeSync(log);
      writeRecord(launchFile, { ...launched, endedAt: new Date(now()).toISOString(), exit });
      resolvePromise(exit);
    };
    child.on('error', () => settle(1));
    child.on('close', (code) => settle(code ?? 1));
  });
}

// Runs this file for `launch` as a detached process, which outlives its
// caller. Until it records the run's own process, its own holds the run, so
// that no second start slips in before it.
export function launchDetached(launch) {
  const child = spawn(process.execPath, [launchScript, JSON.stringify(launch)], { cwd: launch.cwd, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  try {
    writeRecord(join(launch.folder, LAUNCH_FILE), launchRecord(launch.how, child.pid), { exclusive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

// The most of a log one read returns.
const LOG_CHUNK = 256 * 1024;

// The log `file` from the byte `from`, as much as one read returns: its text,
// `next`, the byte the next read starts from, and `size`, the log's, so that a
// reader follows it as it grows. A log shorter than `from` was started anew,
// and is read from its start.
export function readLog(file, from) {
  const size = statSync(file).size;
  const start = from > size ? 0 : from;
  const buffer = Buffer.alloc(Math.min(size - start, LOG_CHUNK));
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    closeSync(fd);
  }
  const whole = wholeUtf8(buffer);
  return { from: start, next: start + whole, size, text: buffer.subarray(0, whole).toString('utf8') };
}

// The length of `buffer` up to its last whole UTF-8 character, so that a read
// that ends inside one leaves it to the next.
function wholeUtf8(buffer) {
  for (let back = 1; back <= Math.min(4, buffer.length); back += 1) {
    const byte = buffer[buffer.length - back];
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? buffer.length - back : buffer.length;
  }
  return buffer.length;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await launchAuto(JSON.parse(process.argv[2]));
}
