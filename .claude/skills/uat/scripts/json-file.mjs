// Reads and writes the JSON records of the /uat skill's scripts: state.json,
// the results, step.json, launch.json, queue.json and the rest. Every script
// that reads or writes one goes through this module, so that a fix to how a
// record is written reaches them all (#258).

import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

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

// The JSON `text` holds, as readJsonText read it, or null when it does not
// parse.
export function parseJsonOrNull(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The text of the record `file`, as it is on disk, or null when there is
// none: what a reader compares to tell whether a record changed. On Windows
// a record another process is removing is refused for a moment, so the read
// is tried again.
export function readJsonText(file) {
  try {
    return retried(() => readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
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
//
// On Windows the exclusive create's draft is not removed but renamed onto
// `file`, which leaves the record one name: a record whose second name was
// removed is sometimes refused every later replace, with EPERM, for minutes,
// as Windows Defender scans the draft while it is removed (#303). The rename
// is made only while `file` is still the draft's file, so that a record
// another process wrote in between is never overwritten.
export function writeJson(file, value, { exclusive = false } = {}) {
  const draft = `${file}.${process.pid}.draft`;
  try {
    retried(() => rmSync(draft, { force: true }));
    writeFileSync(draft, jsonText(value));
    if (!exclusive) retried(() => renameSync(draft, file));
    else {
      retried(() => linkSync(draft, file));
      if (process.platform === 'win32' && sameFile(draft, file)) retried(() => renameSync(draft, file));
    }
  } finally {
    try {
      retried(() => rmSync(draft, { force: true }));
    } catch {
      // Left for the next write to remove: its name ends in .draft.
    }
  }
}

// The text writeJson writes for `value`: two-space JSON and a newline.
export const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

// Removes `file`, if it is there, tried again as a rename is on Windows.
export const removeJson = (file) => retried(() => rmSync(file, { force: true }));

// Whether the paths `a` and `b` name one file, as two links of it do.
function sameFile(a, b) {
  try {
    const [one, other] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return one.dev === other.dev && one.ino === other.ino;
  } catch {
    return false;
  }
}

// Runs `action`, a read, a link, a rename or a removal. On Windows one is
// refused for a moment while another process has the file open or is
// removing it, so it is tried again, 50 times 20 ms apart: about a second,
// and a second and a half under the load of the full test suite (#303). A
// refusal that outlasts them is not one of a moment: the one #303 traced,
// which writeJson's exclusive create now avoids, lasted minutes, so trying
// for longer would not help.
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
