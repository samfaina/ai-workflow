// Reads and writes the JSON records of the /uat skill's scripts: state.json,
// the results, step.json, launch.json, queue.json and the rest. Every script
// that reads or writes one goes through this module, so that a fix to how a
// record is written reaches them all (#258).

import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// The JSON in `file`. Throws when there is none or it does not parse.
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// The JSON in `file`, or null when there is none or it does not parse.
export function readJsonOrNull(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

// Writes `value` to `file` whole, as two-space JSON and a newline, so that a
// reader never finds it empty or half written, as one that reads while the
// file is being written does on Linux: it is written to a draft of its own,
// which then takes `file`'s name. The draft's name ends in .draft, so a
// listing of a folder's .json files never takes it for a record. With
// `exclusive`, it is refused with EEXIST when `file` is already there, and
// `file` is left as it was. The draft is removed whether the write succeeds
// or fails. A failure to remove it never turns a written record into an
// error, and a draft left behind that way is removed before the next write
// from this process, since after an exclusive create it is a link to `file`,
// and writing through it would write `file` in place.
export function writeJson(file, value, { exclusive = false } = {}) {
  const draft = `${file}.${process.pid}.draft`;
  try {
    retried(() => rmSync(draft, { force: true }));
    writeFileSync(draft, `${JSON.stringify(value, null, 2)}\n`);
    if (exclusive) linkSync(draft, file);
    else retried(() => renameSync(draft, file));
  } finally {
    try {
      retried(() => rmSync(draft, { force: true }));
    } catch {
      // Left for the next write to remove: its name ends in .draft.
    }
  }
}

// Runs `action`, a rename or a removal. On Windows one is refused for a moment
// while another process has the file open, so it is tried again.
function retried(action) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 50) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}
