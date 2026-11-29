// The UAT variables from the Windows user environment, HKCU\Environment. On
// Windows a process gets a copy of the environment when it starts, so a
// variable set with `setx` or in the Environment Variables dialog reaches no
// process started before then, such as a terminal of an app that was already
// open. The board, the queue and auto read each UAT variable missing from
// their own environment from the user environment instead, so that no new
// terminal is needed after `setx`, and every run they start inherits it. A
// value in the process environment wins, so a value changed with `setx`
// reaches only a process started after the change. No value read is ever
// printed or logged, UAT_GH_TOKEN least of all. Outside Windows nothing is
// read.
//
// UAT_USER_ENVIRONMENT, which only tests set, names a JSON file of variables
// that stands in for the user environment, on every platform, so that no test
// reads the real one.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { readJson } from './json-file.mjs';

// The variables the person sets once for the board, the queue and auto.
export const USER_VARIABLES = ['UAT_SOURCE', 'UAT_TARGET', 'UAT_GH_TOKEN', 'UAT_MAX_FIVE_HOUR', 'UAT_MAX_WEEKLY'];

const FAKE_FILE_VARIABLE = 'UAT_USER_ENVIRONMENT';

// How long the read waits for PowerShell before it reads nothing.
const READ_WAIT = 30_000;

// Sets in process.env each of USER_VARIABLES it lacks, or holds empty, that
// the user environment holds.
export function fillFromUserEnvironment() {
  const missing = USER_VARIABLES.filter((name) => !process.env[name]);
  if (missing.length === 0) return;
  const read = readUserEnvironment(missing);
  for (const name of missing) if (read[name]) process.env[name] = read[name];
}

// The variables `names` the user environment holds, as { name: value }: the
// fake's, else on Windows the registry's, and elsewhere none.
function readUserEnvironment(names) {
  const fake = process.env[FAKE_FILE_VARIABLE];
  const all = fake ? readJson(fake) : process.platform === 'win32' ? readRegistry(names) : {};
  return Object.fromEntries(names.filter((name) => typeof all[name] === 'string').map((name) => [name, all[name]]));
}

// The variables `names` HKCU\Environment holds, read by the Windows
// PowerShell that ships with Windows, so that no dependency is added (ADR
// 0008), with a REG_EXPAND_SZ value expanded.
// Each value comes back as base64 of its UTF-8, so that no code page changes
// it on the way. A read that fails reads nothing, and says nothing: its
// output could hold a value.
function readRegistry(names) {
  const script = `foreach ($name in ${names.map((name) => `'${name}'`).join(', ')}) { $value = [Environment]::GetEnvironmentVariable($name, 'User'); if ($value) { $name + '=' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)) } }`;
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: READ_WAIT,
    windowsHide: true,
  });
  if (result.status !== 0 || typeof result.stdout !== 'string') return {};
  const read = {};
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.match(/^(UAT_[A-Z_]+)=([A-Za-z0-9+/=]*)$/);
    if (match && names.includes(match[1])) read[match[1]] = Buffer.from(match[2], 'base64').toString('utf8');
  }
  return read;
}
