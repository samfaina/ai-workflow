// The hold on UAT_TARGET: queue.json there names the process that holds it,
// a queue's, or the board's while it starts a run, and it counts only while
// that process is alive. run.mjs takes and lets go of it through this module.
//
// A hold that names a live process other than the caller is never removed or
// overwritten by the caller (#265). A missing hold is taken with an exclusive
// create. Any change to a hold that is there, the take-over of a stale one,
// the take-over of one handed to the caller, or letting one go, goes through
// a claim on the text it changes: a file beside queue.json, created
// exclusively, whose name comes from that text. Only the process that holds
// the claim changes the hold, and only once it has read it again and found
// the text unchanged, so of several processes that race for one stale hold,
// at most one replaces it. A claim whose process ended before it changed the
// hold, as a crash leaves it, is passed over through a claim on that claim.

import { createHash } from 'node:crypto';

import { jsonText, readJsonText as textOf, removeJson, writeJson } from './json-file.mjs';

// Whether `pid` names a live process.
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Takes the hold in `file`, queue.json, for the process `pid`, as a record
// that names it and `startedAt`. `handed` is the record of a hold handed to
// this process, by the board that started it: one that names exactly that is
// taken over even while its process is alive. `isAlive` says whether a
// process is alive, and `onStep` is called with the name of each step, 'read'
// once the hold is read and 'claimed' once a claim on it is held, which a
// test uses to step a race through.
//
// Returns { held: true, record, holds, release } when this process holds
// `file`: `holds()` says whether it still does, and `release()` lets it go,
// removing `file` only while it still names this process, and says whether
// it did. Otherwise returns { held: false, holder }: `holder` is the record
// of the live process that holds `file`, or null when another process took
// it or is taking it at the same moment.
export function takeHold(file, { startedAt, pid = process.pid, handed = null, isAlive = alive, onStep = () => {} }) {
  const who = { pid, isAlive, onStep };
  const liveOther = (record) => record !== null && record.pid !== pid && isAlive(record.pid);
  const seen = textOf(file);
  onStep('read');
  const current = recordIn(seen);
  const isHanded = handed !== null && current !== null && current.pid === handed.pid && current.startedAt === handed.startedAt;
  if (!isHanded && liveOther(current)) return { held: false, holder: current };

  const record = { pid, startedAt };
  const took = seen === null ? created(file, record) : replaced(file, seen, record, who);
  if (!took) {
    const now = recordIn(textOf(file));
    return { held: false, holder: liveOther(now) ? now : null };
  }
  const mine = jsonText(record);
  return { held: true, record, holds: () => textOf(file) === mine, release: () => replaced(file, mine, null, who) };
}

// Whether `record` was created as `file`, which was missing.
function created(file, record) {
  try {
    writeJson(file, record, { exclusive: true });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

// Whether `file`, read as `seen`, was replaced with `value`, or removed when
// it is null: under a claim on `seen`, and only while `file` still holds it.
function replaced(file, seen, value, who) {
  const chain = claimed(file, seen, who);
  if (chain === null) return false;
  try {
    who.onStep('claimed');
    if (textOf(file) !== seen) return false;
    if (value === null) removeJson(file);
    else writeJson(file, value);
    return true;
  } finally {
    // Once `file` no longer holds `seen`, or this process gave up on it, no
    // claim on `seen` is needed. A claim left behind is passed over once its
    // process has ended.
    for (const claim of chain) {
      try {
        removeJson(claim);
      } catch {
        // Passed over, as one whose process ended.
      }
    }
  }
}

// The claim on `seen`, the text of `file`, for `who`: the claims it passed
// over, each one's process ended, then its own, or null when a live process
// holds one.
function claimed(file, seen, who) {
  const chain = [];
  for (let claim = claimFile(file, seen); ; ) {
    try {
      writeJson(claim, { pid: who.pid }, { exclusive: true });
      return [...chain, claim];
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const text = textOf(claim);
    // Removed since: claim it again.
    if (text === null) continue;
    const holder = recordIn(text);
    if (holder !== null && holder.pid !== who.pid && who.isAlive(holder.pid)) return null;
    chain.push(claim);
    claim = claimFile(file, `${claim}\n${text}`);
  }
}

// The claim file beside `file` for `text`.
const claimFile = (file, text) => `${file}.${createHash('sha256').update(text).digest('hex').slice(0, 16)}.claim`;

// The record `text` holds, with a pid, or null.
function recordIn(text) {
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    return record !== null && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}
