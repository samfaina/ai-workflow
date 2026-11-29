// When an unattended run stops starting cases: the UAT queue's cut-off and its
// stop request, which `run.mjs queue` and the `auto` runs it starts both read
// before each case. It also gives the time it is: every UAT script and the
// tests' fake `claude` read it through now(), and none reads the system's
// clock itself, so that a test can inject the clock (#259).

import { existsSync, readFileSync } from 'node:fs';

import { Refused } from './refused.mjs';

// The time it is, in epoch milliseconds: the system's clock, or with
// UAT_CLOCK, which only tests set, the time the file it names holds, read anew
// each time so that a test can move it while a run goes on. The processes a
// run starts inherit UAT_CLOCK, so they all read the same file.
export function now() {
  const file = process.env.UAT_CLOCK;
  if (!file) return Date.now();
  const time = Date.parse(readFileSync(file, 'utf8').trim());
  if (Number.isNaN(time)) throw new Refused(`UAT_CLOCK names ${file}, which holds no time`);
  return time;
}

// A cut-off time of day, as HH:MM in the local time zone.
export const CUT_OFF = /^([01]?\d|2[0-3]):([0-5]\d)$/;

// The moment of the cut-off `hhmm` for a queue that starts at `from`: the
// occurrence of that time of day nearest to it, so that a queue started at
// 23:00 with 06:00 runs until the next morning, and one started at 07:00 has
// passed it and starts nothing.
export function cutOffAt(hhmm, from = now()) {
  const [, hours, minutes] = hhmm.match(CUT_OFF).map(Number);
  const day = new Date(from);
  const occurrences = [-1, 0, 1].map((offset) => new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset, hours, minutes).getTime());
  return occurrences.reduce((nearest, at) => (Math.abs(at - from) < Math.abs(nearest - from) ? at : nearest));
}

// What each reason stopReason gives says, for the output of auto and queue.
export const STOP_REASONS = {
  'cut-off': 'its cut-off has passed',
  'stop-requested': 'a stop request asked it to stop after the current case',
};

// Why no new case starts, or null: 'stop-requested' while the file
// `stopFile` exists, or 'cut-off' once the moment `until` has come.
export function stopReason({ until, stopFile }) {
  if (stopFile && existsSync(stopFile)) return 'stop-requested';
  if (until !== undefined && now() >= until) return 'cut-off';
  return null;
}
