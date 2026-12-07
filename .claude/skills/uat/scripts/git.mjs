// Runs `git -C <dir> <args>` for the /uat skill's scripts. Every script that
// waits for git in a folder goes through this module, so the options each
// such call needs live in one place: UTF-8 output, and windowsHide, since a
// detached UAT run has no console and git would open a window of its own
// (#340, #341). The review step's bounded fetch, an asynchronous spawn with a
// timeout of its own, stays with its script.

import { spawnSync } from 'node:child_process';

import { Refused } from './refused.mjs';

// The whole result of `git -C dir args`, with the environment variables of
// `env` added to the process's own.
export function gitResult(dir, args, env = {}) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true });
}

// The output of `git -C dir args` as git prints it, its leading spaces kept,
// as the columns of `status --porcelain` need. Throws a refusal that names
// the command, the folder and what git said when git fails.
export function gitOutput(dir, args, env = {}) {
  const result = gitResult(dir, args, env);
  if (result.status !== 0) throw new Refused(`git ${args.join(' ')} failed in ${dir}: ${result.stderr.trim()}`);
  return result.stdout;
}

// The trimmed output of `git -C dir args`, or the refusal of gitOutput.
export const git = (dir, args, env = {}) => gitOutput(dir, args, env).trim();

// The trimmed output of `git -C dir args`, or null when git fails.
export function tryGit(dir, args) {
  const result = gitResult(dir, args);
  return result.status === 0 ? result.stdout.trim() : null;
}
