// The hold on UAT_TARGET: queue.json there names the process that holds it,
// a queue's, or the board's while it starts a run, and it counts only while
// that process is alive. run.mjs reads, takes and lets go of it through this
// module.
//
// A hold that names a live process is never removed or overwritten by
// another process (#265), and a process that holds it is refused a second
// hold, so the board's starts never take each other's. The one exception is
// the hold the board hands to the queue it starts, which that queue takes
// over. A missing hold is taken with an exclusive create. Any change to a
// hold that is there, the take-over of a stale one, the take-over of a
// handed one, or letting one go, goes through a claim on the text it
// changes: a file beside queue.json, created exclusively, whose name comes
// from that text. Only the process that holds the claim changes the hold,
// and only once it has read it again and found the text unchanged, so of
// several processes that race for one stale hold, at most one replaces it.
// A claim is held for a moment only, so one whose process ended, as a crash
// leaves it, or that is older than CLAIM_LIFETIME, as one is once another
// process has the pid of the one that made it, is passed over through a
// claim on that claim.

import { createHash } from 'node:crypto';

import { jsonText, parseJsonOrNull, readJsonText, removeJson, writeJson } from './json-file.mjs';

// How long a claim holds, in milliseconds: far longer than the read and the
// write it is made for. Even on Windows, where json-file.mjs tries a refused
// write again, a write takes about a second and a half at most, under the load
// of the full test suite, before it gives up (#303).
const CLAIM_LIFETIME = 60_000;

// Whether the process `pid` is alive. Signal 0 only tests it, and EPERM
// means it is alive under another user.
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The hold in `file`, queue.json, of a live process other than `pid`, or
// null when there is none or its process is gone.
export function holderOf(file, pid = process.pid) {
  const held = recordIn(readJsonText(file));
  return held !== null && held.pid !== pid && alive(held.pid) ? held : null;
}

// Takes the hold in `file`, queue.json, for the process `pid`, as a record
// that names it and when it started, as `now()`, this process's clock in
// milliseconds, reads it. `handed` is the record of a
// hold handed to this process, by the board that started it: one that names
// exactly that is taken over even while its process is alive. `isAlive` says
// whether a process is alive, and `onStep` is called with the name of each
// step, 'read' once the hold is read and 'claimed' once a claim on it is
// held, which a test uses to step a race through.
//
// Returns { held: true, record, holds, release } when this process holds
// `file`: `holds()` says whether it still does, and `release()` lets it go,
// removing `file` only while it still names this process, and says whether
// it did. Otherwise returns { held: false, holder }: `holder` is the record
// of the live process that holds `file`, or null when another process took
// it or is taking it at the same moment.
export function takeHold(file, { now, pid = process.pid, handed = null, isAlive = alive, onStep = () => {} }) {
  const taker = { pid, now, isAlive, onStep };
  // This process's own hold counts too: the board holds it for one start
  // while it waits for the queue it started.
  const holding = (record) => record !== null && (record.pid === pid || isAlive(record.pid));
  const seen = readJsonText(file);
  onStep('read');
  const current = recordIn(seen);
  const isHanded = handed !== null && current !== null && current.pid === handed.pid && current.startedAt === handed.startedAt;
  if (!isHanded && holding(current)) return { held: false, holder: current };

  const record = { pid, startedAt: new Date(now()).toISOString() };
  const took = seen === null ? created(file, record) : replaced(file, seen, record, taker);
  if (!took) {
    const after = recordIn(readJsonText(file));
    return { held: false, holder: holding(after) ? after : null };
  }
  const mine = jsonText(record);
  return { held: true, record, holds: () => readJsonText(file) === mine, release: () => replaced(file, mine, null, taker) };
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
// it is null, by `taker`: under a claim on `seen`, and only while `file`
// still holds it.
function replaced(file, seen, value, taker) {
  const chain = claimed(file, seen, taker);
  if (chain === null) return false;
  try {
    taker.onStep('claimed');
    if (readJsonText(file) !== seen) return false;
    if (value === null) removeJson(file);
    else writeJson(file, value);
    return true;
  } finally {
    // Once `file` no longer holds `seen`, or this process gave up on it, no
    // claim on `seen` is needed.
    for (const claim of chain) {
      try {
        removeJson(claim);
      } catch {
        // Passed over once it is older than a claim lasts.
      }
    }
  }
}

// The claim on `seen`, the text of `file`, for `taker`: the claims it passed
// over, then its own, or null when another process holds one.
function claimed(file, seen, taker) {
  const at = taker.now();
  const chain = [];
  for (let claim = claimFile(file, seen); ; ) {
    try {
      writeJson(claim, { pid: taker.pid, at: new Date(at).toISOString() }, { exclusive: true });
      return [...chain, claim];
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const text = readJsonText(claim);
    // Removed since: claim it again.
    if (text === null) continue;
    const holder = recordIn(text);
    const passedOver = holder === null || holder.pid === taker.pid || !taker.isAlive(holder.pid) || !(Date.parse(holder.at) > at - CLAIM_LIFETIME);
    if (!passedOver) return null;
    chain.push(claim);
    claim = claimFile(file, `${claim}\n${text}`);
  }
}

// The claim file beside `file` for `text`.
const claimFile = (file, text) => `${file}.${createHash('sha256').update(text).digest('hex').slice(0, 16)}.claim`;

// The record `text` holds, an object, or null when there is no text or it
// holds none.
function recordIn(text) {
  const record = text === null ? null : parseJsonOrNull(text);
  return record !== null && typeof record === 'object' ? record : null;
}
