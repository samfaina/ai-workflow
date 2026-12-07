// What a UAT step or run leaves running (#336): a case session can start a
// process from its working copy, a server a reviewer probes or a verify skill
// whose Stop did not run, and nothing else stops it. Left running, it holds a
// port a later run's case needs and keeps `clean` from deleting the folder.
// The UAT driver stops what each step left once the step is graded, and
// `run.mjs clean` what the run left before it deletes, both through
// stopProcessesUnder.
//
// A process is the folder's when its command line or its executable lies
// under the folder: the folder named whole, as a path that the next character
// does not carry on (`repo` is not `repo2`), compared with either slash, and on
// Windows in any case, for the folder as given and its real path alike. No
// other process is: one that only has its current directory there cannot be
// found by its command line, which is why `clean` names that case when a
// delete still fails. The process doing the stopping and its ancestors are
// never stopped, whatever their command line names, nor any pid `exclude`
// names.
//
// Each such process is stopped with its tree: on Windows `taskkill /PID <pid>
// /T /F`, since a case session starts processes through `cmd /c` and the root
// cmd may not name the folder itself, and elsewhere a SIGKILL to the process
// and each of its descendants. A process that exits between the listing and
// the kill is no error. The processes are listed with what the platform has,
// with no dependency (docs/adr/0008-scripts-are-dependency-free-node.md): on
// Windows Win32_Process through pwsh, on Linux /proc, elsewhere ps.

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

import { now as clockNow } from './clock.mjs';
import { Refused } from './refused.mjs';

// The record of what a step left running, in its step folder: one entry per
// process stopped, `{ pid, commandLine, executable, stoppedAt }`. A step that
// left nothing running has no such file.
export const LEFT_RUNNING_FILE = 'left-running.json';

// What `fn` returns, or null when it throws: a process can exit while it is
// read, and a path need not exist on this machine.
function orNull(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

// How a listing command runs: hidden, as a detached run has no console, and
// for a minute at most, so that a listing that hangs fails instead of holding
// the run.
const LISTING_OPTIONS = { encoding: 'utf8', windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };

// The processes of a Windows machine, from Win32_Process through pwsh, its
// output in UTF-8 so that a path with any letter in it reads as it is.
const WINDOWS_LISTING = [
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; commandLine = $_.CommandLine; executable = $_.ExecutablePath } } | ConvertTo-Json -Compress',
].join('; ');

// Every process of this Windows machine, as listProcesses gives them.
function listWindows() {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTING], LISTING_OPTIONS);
  if (result.error || result.status !== 0) throw new Refused(`could not list the processes through pwsh: ${result.error?.message ?? result.stderr.trim()}`);
  const listed = JSON.parse(result.stdout);
  return Array.isArray(listed) ? listed : [listed];
}

// What /proc holds of `pid`, or null for one that exited while it was read.
function procEntry(pid) {
  const stat = orNull(() => readFileSync(`/proc/${pid}/stat`, 'utf8'));
  if (stat === null) return null;
  const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
  const args = orNull(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  const commandLine = args ? args.replace(/\0+$/, '').replaceAll('\0', ' ') : null;
  return { pid, ppid, commandLine: commandLine || null, executable: orNull(() => readlinkSync(`/proc/${pid}/exe`)) };
}

// Every process of this machine on another platform, as listProcesses gives
// them: from /proc, or where there is none, as on macOS, from ps, which shows
// the command line but not the executable.
function listPosix() {
  const pids = orNull(() => readdirSync('/proc').filter((name) => /^\d+$/.test(name)));
  if (pids !== null && pids.length > 0) return pids.map((name) => procEntry(Number(name))).filter(Boolean);
  const result = spawnSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], LISTING_OPTIONS);
  if (result.error || result.status !== 0) throw new Refused(`could not list the processes through ps: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout.split('\n').flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s(.*)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), commandLine: match[3].trim() || null, executable: null }] : [];
  });
}

// Every process of this machine, each { pid, ppid, commandLine, executable },
// with null for what the platform does not show.
export const listProcesses = (platform = process.platform) => (platform === 'win32' ? listWindows() : listPosix());

// `text` as paths are compared: forward slashes, a file URL as the path it
// names (`file:///C:/x` as `C:/x`, `file:///x` as `/x`), and on Windows lower
// case.
const comparable = (text, platform) => {
  const slashed = text.replaceAll('\\', '/').replace(/file:\/\/(?:\/(?=[A-Za-z]:))?/gi, '');
  return platform === 'win32' ? slashed.toLowerCase() : slashed;
};

// `folder` in each form a process may name it: as given, absolute, and its
// real path, comparable and with no trailing slash.
function folderForms(folder, platform) {
  const absolute = (platform === 'win32' ? win32 : posix).resolve(folder);
  const forms = [absolute, orNull(() => realpathSync(absolute)), orNull(() => realpathSync.native(absolute))].filter(Boolean);
  return [...new Set(forms.map((form) => comparable(form, platform).replace(/\/+$/, '')))];
}

// A character of a path's name: `repo` followed by one is another folder, as
// `repo2` or `repo.bak`, and one before it, or a slash, makes it the tail of
// another path, as `/other/repo`.
const NAME_CHARACTER = /[\p{L}\p{N}_.~-]/u;

// Whether the command line `text`, comparable, names the folder `form`, one of
// folderForms, or a path under it.
function namesFolder(text, form) {
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
    const before = at === 0 ? '' : text[at - 1];
    const after = text[at + form.length] ?? '';
    if ((before === '' || !(NAME_CHARACTER.test(before) || before === '/')) && (after === '' || !NAME_CHARACTER.test(after))) return true;
  }
  return false;
}

// Whether `entry`'s command line or executable lies under one of `forms`.
function liesUnder(entry, forms, platform) {
  const line = entry.commandLine ? comparable(entry.commandLine, platform) : null;
  const executables = entry.executable ? [entry.executable, orNull(() => realpathSync(entry.executable))].filter(Boolean).map((path) => comparable(path, platform)) : [];
  return forms.some((form) => (line !== null && namesFolder(line, form)) || executables.some((path) => path === form || path.startsWith(`${form}/`)));
}

// Stops `pid` with its tree, and says whether it was there to stop.
function stopOne(pid, { platform, run, signal }) {
  if (platform === 'win32') return run('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).status === 0;
  try {
    signal(pid, 'SIGKILL');
    return true;
  } catch {
    // ESRCH: it exited since the listing.
    return false;
  }
}

// Stops every process under `folder`, as above, and returns one entry per
// process stopped, { pid, commandLine, executable, stoppedAt }, each parent
// before the processes it started: those that matched, and the descendants
// that went with them. A process that exited before its kill is left out,
// unless an ancestor's kill took it.
//
// `list` gives the processes, as listProcesses does; `run` (spawnSync) runs
// taskkill and `signal` (process.kill) sends SIGKILL; `self` is the pid doing
// the stopping, whose ancestors `list` shows; `now` gives the time of each
// stop. Tests pass them.
export function stopProcessesUnder(folder, options = {}) {
  const { exclude = [], platform = process.platform, list = listProcesses, run = spawnSync, signal = process.kill, self = process.pid, now = () => new Date(clockNow()) } = options;
  const processes = list(platform);
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const spared = new Set([...exclude, self]);
  for (let at = byPid.get(self)?.ppid; byPid.has(at) && !spared.has(at); at = byPid.get(at).ppid) spared.add(at);

  const forms = folderForms(folder, platform);
  const children = new Map();
  for (const entry of processes) children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry]);
  // Each process that matched, then the descendants it took with it, depth first.
  const order = [];
  const taken = new Set();
  const take = (entry) => {
    if (taken.has(entry.pid) || spared.has(entry.pid)) return;
    taken.add(entry.pid);
    order.push(entry);
    for (const child of children.get(entry.pid) ?? []) take(child);
  };
  const matched = new Set(processes.filter((entry) => !spared.has(entry.pid) && liesUnder(entry, forms, platform)).map((entry) => entry.pid));
  // A process that matched under one that matched too goes with that one's tree.
  const underMatched = (entry) => {
    const seen = new Set([entry.pid]);
    for (let at = entry.ppid; byPid.has(at) && !seen.has(at); at = byPid.get(at).ppid) {
      if (matched.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  for (const entry of processes) if (matched.has(entry.pid) && !underMatched(entry)) take(entry);

  const stopped = new Set();
  const entries = [];
  for (const entry of order) {
    const killed = stopOne(entry.pid, { platform, run, signal });
    if (!killed && !stopped.has(entry.ppid)) continue;
    stopped.add(entry.pid);
    entries.push({ pid: entry.pid, commandLine: entry.commandLine ?? null, executable: entry.executable ?? null, stoppedAt: now().toISOString() });
  }
  return entries;
}
