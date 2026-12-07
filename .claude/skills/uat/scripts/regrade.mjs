// `run.mjs regrade`: the UAT driver's grade judgement run again on a finished
// step of an unattended run, with the grader of this checkout, to see what a
// grader fix changes. It only reports: it writes `regrade-<time>.json` in the
// step folder, beside grades.json, and never touches the run's result,
// state.json or the UAT ledger. For a better grade to reach the ledger, the
// batch is retried and runs again (ADR 0019).
//
// It grades from what the step folder holds, so it works only until the run
// is cleaned, and only on a step the driver ran: one conducted with a person
// leaves no ended.txt.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { now } from './clock.mjs';
import { DEFAULT_JUDGE_MODEL, ENDED_FILE, gradeStep, kitRoot, requirePlan, stepLogs, turnsLogged } from './driver.mjs';
import { fingerprint, readCase } from './fingerprint.mjs';
import { assertionResultsOf, SKIPPED, validateGrades } from './grades.mjs';
import { readJson, readJsonOrNull, writeJson } from './json-file.mjs';
import { Refused } from './refused.mjs';

// A git command in this checkout, the one whose grader regrades.
function kitGit(...args) {
  const result = spawnSync('git', ['-C', kitRoot, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Refused(`git ${args.join(' ')} failed in ${kitRoot}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// The step folder of case `id`, refused when it holds nothing to grade.
function finishedStep(runDir, state, id) {
  if (!state.cases.includes(id)) throw new Refused(`no case ${id} in this run: it holds ${state.cases.join(', ')}`);
  const recorded = state.results[id];
  if (!recorded) throw new Refused(`${id} has no result yet: its step is under way or has not started, and only a finished step is regraded`);
  if (recorded.verdict === SKIPPED) throw new Refused(`${id} was skipped (${SKIPPED}): it has no grade to run again. Retry the batch to run it`);
  const stepDir = join(runDir, 'steps', id);
  const stepFile = join(stepDir, 'step.json');
  if (!existsSync(stepFile)) throw new Refused(`the step folder of ${id} is gone: clean deleted it with the session logs, the checks and the working copy, so nothing is left to grade`);
  if (!existsSync(join(stepDir, ENDED_FILE))) {
    throw new Refused(`the step folder of ${id} holds no ${ENDED_FILE}, which only the UAT driver writes: a step conducted with a person is not regraded. Check its grades by hand against GRADING.md`);
  }
  const checks = readJsonOrNull(join(stepDir, 'checks.json'));
  if (!checks?.final) throw new Refused(`the step folder of ${id} holds no final checks.json, so the step's assertions were never checked`);
  const { workdir } = readJson(stepFile);
  return { stepDir, workdir, checks, recorded };
}

// The cases after `id` in the run that started in its working copy: each one
// that continued it since its step ended.
function movedOnBy(runDir, state, id, workdir) {
  return state.cases.slice(state.cases.indexOf(id) + 1).filter((later) => readJsonOrNull(join(runDir, 'steps', later, 'step.json'))?.workdir === workdir);
}

// Writes `value` to a new regrade file in `stepDir`, named for `gradedAt`,
// never over an earlier one. Returns its path.
function writeRegrade(stepDir, gradedAt, value) {
  const stamp = gradedAt.replace(/[:.]/g, '-');
  for (let n = 1; ; n += 1) {
    const file = join(stepDir, `regrade-${stamp}${n === 1 ? '' : `-${n}`}.json`);
    try {
      writeJson(file, value, { exclusive: true });
      return file;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

// Regrades the step of `options.case` in the run folder `options.run`, and
// returns what regrade prints.
export function regrade(options) {
  requirePlan('a regrade', 'regrade');
  const runDir = resolve(options.run);
  const stateFile = join(runDir, 'state.json');
  if (!existsSync(stateFile)) throw new Refused(`no run in ${runDir}: give --run the folder of the run that ran the case`);
  const state = readJson(stateFile);
  const id = options.case;
  const { stepDir, workdir, checks, recorded } = finishedStep(runDir, state, id);
  const casesDir = resolve(options['cases-dir'] ?? state.casesDir);
  const uatCase = readCase(casesDir, id);

  const warnings = [];
  const kitCommit = kitGit('rev-parse', 'HEAD');
  if (kitGit('status', '--porcelain') !== '') warnings.push(`the kit checkout has uncommitted changes: they graded, and commit ${kitCommit} does not hold them`);
  const ran = readJsonOrNull(join(runDir, 'results', `${id}.json`))?.fingerprint;
  if (ran !== undefined && ran !== fingerprint(casesDir, id)) {
    warnings.push(`the case file of ${id} in ${casesDir} has changed since the step ran: the grade reads the case as it is now`);
  }
  const movedOn = movedOnBy(runDir, state, id, workdir);
  if (movedOn.length > 0) {
    warnings.push(`later cases continued in the working copy of ${id}, so it holds their changes too: ${movedOn.join(', ')}`);
  }

  const judgeModel = options['judge-model'] ?? DEFAULT_JUDGE_MODEL;
  const step = { id, uatCase, stepDir, workdir, judgeModel, ...stepLogs(stepDir), turnsRun: turnsLogged(stepDir) };
  const ended = readFileSync(join(stepDir, ENDED_FILE), 'utf8').replace(/\n$/, '');
  // The grades as the checks accepted them, each criterion under the case's
  // text, as record would have saved them.
  let grades;
  const accept = (reply) => {
    try {
      grades = validateGrades(reply, uatCase, assertionResultsOf(checks), checks);
      return null;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return error.message;
    }
  };
  gradeStep(step, { ended, checks, accept, movedOn });

  const gradedAt = new Date(now()).toISOString();
  const file = writeRegrade(stepDir, gradedAt, { grades, gradedAt, kitCommit, judgeModel, recorded: { verdict: recorded.verdict, line: recorded.line }, warnings });
  return { status: 'regraded', case: id, recorded: recorded.verdict, regraded: grades.verdict, file, warnings };
}
