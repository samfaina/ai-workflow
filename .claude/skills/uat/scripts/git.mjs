// Runs `git -C <dir> <args>` for the /uat skill's scripts. Every script that
// waits for git in a folder goes through this module, so the options each
// such call needs live in one place: UTF-8 output, and windowsHide, since a
// detached UAT run has no console and git would open a window of its own
// (#340, #341). So does the board's fetch of the ref a run starts at, which
// tells a ref origin lacks from a git that did not start (#343). The review
// step's bounded fetch, an asynchronous spawn with a timeout of its own,
// stays with its script.

import { spawnSync } from 'node:child_process';

import { Refused } from './refused.mjs';

// The whole result of `git -C dir args`, with the environment variables of
// `env` added to the process's own.
export function gitResult(dir, args, env = {}) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true });
}

// Whether the git of `result` never started, such as when no git is on the
// PATH: its result then holds the error of its spawn and no output.
const notStarted = (result) => result.error !== undefined && typeof result.stderr !== 'string';

// Why the git of `result` failed: what it said, or the error of its spawn
// when it never started.
const whyFailed = (result) => (notStarted(result) ? `git did not start: ${result.error.message}` : result.stderr.trim());

// The refusal for `git -C dir args`, whose result is `result`, failing: it
// names the command, the folder and why git failed.
const refusal = (dir, args, result) => new Refused(`git ${args.join(' ')} failed in ${dir}: ${whyFailed(result)}`);

// The output of `git -C dir args` as git prints it, its leading spaces kept,
// as the columns of `status --porcelain` need. Throws a refusal that names
// the command, the folder and what git said when git fails, or why git did
// not start when it could not (#343).
export function gitOutput(dir, args, env = {}) {
  const result = gitResult(dir, args, env);
  if (result.status !== 0) throw refusal(dir, args, result);
  return result.stdout;
}

// The trimmed output of `git -C dir args`, or the refusal of gitOutput.
export const git = (dir, args, env = {}) => gitOutput(dir, args, env).trim();

// The trimmed output of `git -C dir args`, or null when git fails.
export function tryGit(dir, args) {
  const result = gitResult(dir, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

// The commit of `ref` on origin, fetched into the repo of `dir`, for a run the
// board starts at that ref. Refuses when origin has no such ref, and with the
// refusal of gitOutput when git did not start (#343).
export function fetchRef(dir, ref) {
  const args = ['fetch', '-q', 'origin', ref];
  const fetched = gitResult(dir, args);
  if (notStarted(fetched)) throw refusal(dir, args, fetched);
  if (fetched.status !== 0) throw new Refused(`origin has no ref ${ref}, so no run started: push it there first (${whyFailed(fetched)})`);
  return git(dir, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
}
