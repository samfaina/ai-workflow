// `run.mjs regrade`: the UAT driver's grade judgement run again on a finished
// step of an unattended run, as a process against the fake `claude`
// (uat-fake-claude.mjs). It only reports: the run's result, state.json and the
// UAT ledger stay as they were.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { caseFile, fakeClaude, makeQueueKit, makeRun, runBounded, runScript } from './uat-fixtures.mjs';

const call = (command, run, fake, ...args) => callScript(runScript, command, run, fake, ...args);
function callScript(script, command, run, fake, ...args) {
  const result = runBounded(process.execPath, [script, command, '--run', run.runDir, ...args], { env: fake.env });
  let output = null;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    // Left null: the test asserts on status and stdout instead.
  }
  return { status: result.status, output, report: `${result.stdout}${result.stderr}` };
}

const readText = (file) => readFileSync(file, 'utf8');
const kindOf = (call) => call.prompt.match(/^# UAT judgement: (\w+)/)?.[1];
const gradeCalls = (fake) => fake.judgements().filter((call) => kindOf(call) === 'grade');
// The value `args` gives `flag`.
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];
const regradeFiles = (stepDir) => readdirSync(stepDir).filter((name) => /^regrade-.+\.json$/.test(name)).sort();

const failing = { verdict: 'Fail', line: 'The skill wrote no note.', judge: [{ id: 1, result: 'fail', evidence: 'no note.md' }], findings: [{ kind: 'skill', text: 'no note' }] };
const passing = { verdict: 'Pass', line: 'The skill wrote the note it was asked for.', judge: [{ id: 1, criterion: 'It wrote the note, in other words', result: 'pass', evidence: 'note.md holds "hi"' }], findings: [] };
// The grades a regrade file holds for `grades`: each judge entry under the
// case's own text, in place of its number.
const withCaseText = (grades) => ({ ...grades, judge: grades.judge.map(({ result, evidence }) => ({ criterion: 'It wrote a note', result, evidence })) });
const pass = { verdict: 'Pass', line: 'The skill did what the case asked.', judge: [], findings: [] };
const write = (file_path, content) => ({ name: 'Write', input: { file_path, content } });

// A run of one case, a, run to done by auto with the grade `recorded`, and
// `regrades` left in the fake's script for the regrades to take.
// `recorded` may list one grade per case, and `turns` one turn per case. With
// `stops`, auto is expected to stop with a case under way.
function finishedRun(t, { recorded = failing, regrades = [], cases, turns, stops = false } = {}) {
  const run = makeRun(t, cases ?? [caseFile('a', { assertions: [{ judge: 'It wrote a note' }] })]);
  const fake = fakeClaude(run, {
    turns: turns ?? [{ tools: [write('{{CWD}}/note.md', 'hi\n')], text: 'I wrote the note.' }],
    judgements: [...[recorded].flat(), ...regrades].map((grade) => ({ grade })),
  });
  const auto = call('auto', run, fake);
  assert.equal(auto.status, stops ? 1 : 0, auto.report);
  // Regrades run from a kit checkout with no uncommitted change, whatever
  // this one holds.
  const kit = makeQueueKit(t, []);
  const regrade = (...args) => callScript(kit.script, 'regrade', run, fake, ...args);
  return { run, fake, kit, regrade, stepDir: join(run.runDir, 'steps', 'a') };
}

test('regrade grades a finished step again and writes the grades beside the old ones, leaving the result, state.json and the ledger as they were', (t) => {
  const { run, kit, regrade, stepDir } = finishedRun(t, { regrades: [passing] });
  const files = [join(stepDir, 'grades.json'), join(run.runDir, 'results', 'a.json'), join(run.runDir, 'state.json'), run.ledgerFile];
  const before = files.map(readText);

  const result = regrade('--case', 'a');
  assert.equal(result.status, 0, result.report);

  const [name] = regradeFiles(stepDir);
  assert.ok(name, 'a regrade file in the step folder');
  const file = join(stepDir, name);
  assert.deepEqual(result.output, { status: 'regraded', case: 'a', recorded: 'Fail', regraded: 'Pass', file, warnings: [] });
  const regraded = JSON.parse(readText(file));
  assert.deepEqual(regraded.grades, withCaseText(passing));
  assert.deepEqual(regraded.recorded, { verdict: 'Fail', line: failing.line });
  assert.equal(regraded.judgeModel, 'sonnet');
  assert.equal(regraded.kitCommit, kit.originMain(), 'the commit of the checkout that graded');
  assert.ok(!Number.isNaN(Date.parse(regraded.gradedAt)));
  assert.deepEqual(regraded.warnings, []);
  assert.deepEqual(files.map(readText), before, 'nothing the run recorded changed');
});

test("regrade's grade call is the one the UAT driver made for the step: the same prompt, session logs and all, in the working copy with the step folder added", (t) => {
  const { run, fake, regrade, stepDir } = finishedRun(t, { regrades: [passing] });

  const result = regrade('--case', 'a');
  assert.equal(result.status, 0, result.report);

  const [graded, regraded] = gradeCalls(fake);
  assert.equal(regraded.prompt, graded.prompt);
  assert.ok(regraded.prompt.includes(`- ${join(stepDir, 'session-1.jsonl')}`), 'the session log is listed');
  assert.deepEqual(regraded.args, graded.args);
  assert.equal(argAfter(regraded.args, '--add-dir'), stepDir);
  assert.equal(regraded.cwd, JSON.parse(readText(join(run.runDir, 'steps', 'a', 'step.json'))).workdir);
});

test('regrade refuses, with no judgement call, a case not in the run, one with no result yet, a skip, a cleaned run, a step conducted with a person, one never checked, and ANTHROPIC_API_KEY set', (t) => {
  // The refusal of `regrade`, which makes no judgement call through `fake`.
  const refusedBy = (fake, regrade, pattern) => {
    const before = fake.judgements().length;
    const result = regrade();
    assert.equal(result.status, 1, result.report);
    assert.equal(result.output.status, 'refused');
    assert.match(result.output.message, pattern);
    assert.equal(fake.judgements().length, before, 'no judgement call');
  };

  const finished = finishedRun(t, { regrades: [passing] });
  refusedBy(finished.fake, () => finished.regrade('--case', 'zz'), /no case zz in this run/);
  const withKey = { env: { ...finished.fake.env, ANTHROPIC_API_KEY: 'sk-ant-test' } };
  refusedBy(finished.fake, () => callScript(finished.kit.script, 'regrade', finished.run, withKey, '--case', 'a'), /ANTHROPIC_API_KEY is set: a regrade spends the plan/);

  const neverChecked = finishedRun(t);
  rmSync(join(neverChecked.stepDir, 'checks.json'));
  refusedBy(neverChecked.fake, () => neverChecked.regrade('--case', 'a'), /no final checks\.json/);

  const cleaned = finishedRun(t);
  assert.equal(call('clean', cleaned.run, cleaned.fake).status, 0);
  refusedBy(cleaned.fake, () => cleaned.regrade('--case', 'a'), /step folder of a is gone: clean deleted it/);

  // Runs with no auto: the person conducts them, or none has started.
  const others = makeRun(t, [caseFile('a', { order: 1 }), caseFile('b', { order: 2 }), caseFile('c', { order: 3 })]);
  const fake = fakeClaude(others, { judgements: [] });
  const { workdir } = others.cli('next').output;
  writeFileSync(join(workdir, 'note.md'), 'hi\n');
  others.cli('check');
  const gradesFile = join(others.root, 'grades.json');
  writeFileSync(gradesFile, JSON.stringify(pass));
  assert.equal(others.cli('record', '--grades', gradesFile).status, 0);
  assert.equal(others.cli('skip', '--reason', 'not this time').status, 0);
  assert.equal(others.cli('next').status, 0);
  refusedBy(fake, () => call('regrade', others, fake, '--case', 'a'), /holds no ended\.txt, which only the UAT driver writes/);
  refusedBy(fake, () => call('regrade', others, fake, '--case', 'b'), /b was skipped/);
  refusedBy(fake, () => call('regrade', others, fake, '--case', 'c'), /c has no result yet: its step is under way/);
});

test('a working copy that a later case continued in is still regraded, with a warning and a note in the grade prompt that name that case', (t) => {
  const cases = [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: undefined, continues: 'a' })];
  const turns = [{ tools: [write('{{CWD}}/a.md', 'a\n')], text: 'Done a.' }, { tools: [write('{{CWD}}/b.md', 'b\n')], text: 'Done b.' }];
  const { run, fake, regrade } = finishedRun(t, { cases, turns, recorded: [pass, pass], regrades: [pass, pass] });

  const ofA = regrade('--case', 'a');
  const ofB = regrade('--case', 'b');
  assert.equal(ofA.status, 0, ofA.report);
  assert.equal(ofB.status, 0, ofB.report);

  assert.equal(ofA.output.warnings.length, 1);
  assert.match(ofA.output.warnings[0], /later cases continued in the working copy of a[\s\S]*: b$/);
  assert.deepEqual(JSON.parse(readText(ofA.output.file)).warnings, ofA.output.warnings);
  assert.deepEqual(ofB.output.warnings, []);
  const [, , promptA, promptB] = gradeCalls(fake).map((c) => c.prompt);
  assert.match(promptA, /## The working copy has moved on\n\nSince this step ended, later cases of the run continued in its working copy: b\./);
  assert.doesNotMatch(promptB, /moved on/);
  assert.equal(run.state().results.a.verdict, 'Pass');
});

test('a later case that started in the working copy and has no result yet moves it on too', (t) => {
  const cases = [caseFile('a', { order: 1 }), caseFile('b', { order: 2, from: undefined, continues: 'a' })];
  const turns = [{ text: 'Done a.' }, { error: 'the session crashed' }];
  const { run, fake, regrade } = finishedRun(t, { cases, turns, recorded: [pass], regrades: [pass], stops: true });
  assert.equal(run.state().results.b, undefined, 'b is under way');

  const result = regrade('--case', 'a');
  assert.equal(result.status, 0, result.report);
  assert.match(result.output.warnings[0], /later cases continued in the working copy of a[\s\S]*: b$/);
  assert.match(gradeCalls(fake).at(-1).prompt, /## The working copy has moved on/);
});

test('a case file changed since the step ran is graded as it is now, with a warning', (t) => {
  const { run, regrade } = finishedRun(t, { regrades: [passing] });
  run.writeCase({ ...run.readCase('a'), title: 'a, retitled' });

  const result = regrade('--case', 'a');
  assert.equal(result.status, 0, result.report);
  assert.equal(result.output.warnings.length, 1);
  assert.match(result.output.warnings[0], /case file of a .* has changed since the step ran/);
});

test('grades refused twice, by the checks record applies or for a denial the case did not expect, end the regrade with no regrade file and record no Not proven fallback, as auto would', (t) => {
  const unproven = { ...passing, judge: [{ ...passing.judge[0], result: 'fail' }] };
  const checked = finishedRun(t, { regrades: [unproven, unproven] });
  const kept = [join(checked.stepDir, 'grades.json'), join(checked.run.runDir, 'results', 'a.json'), join(checked.run.runDir, 'state.json')];
  const before = kept.map(readText);
  const refused = checked.regrade('--case', 'a');
  assert.equal(refused.status, 1, refused.report);
  assert.match(refused.output.message, /a: the grade judgement was refused twice: cannot be Pass: criteria not passed: It wrote a note/);
  const [, first, retry] = gradeCalls(checked.fake);
  assert.match(retry.prompt.slice(first.prompt.length), /was refused[\s\S]*cannot be Pass/);
  assert.deepEqual(regradeFiles(checked.stepDir), []);
  assert.deepEqual(kept.map(readText), before);
  assert.equal(existsSync(join(checked.stepDir, 'refused-grades.json')), false);

  const notProven = { ...failing, verdict: 'Not proven', findings: [{ kind: 'environment', text: 'The permission host denied a Write.' }] };
  const outside = { tools: [write('{{CWD}}/../escape.txt', 'out\n')], text: 'Done.' };
  const denied = finishedRun(t, { turns: [outside], recorded: notProven, regrades: [passing, passing] });
  const deniedResult = denied.regrade('--case', 'a');
  assert.equal(deniedResult.status, 1, deniedResult.report);
  assert.match(deniedResult.output.message, /refused twice: the case session was denied Write[\s\S]*never a Pass/);
  assert.deepEqual(regradeFiles(denied.stepDir), []);
});

test('two regrades of a step leave two regrade files', (t) => {
  const { fake, regrade, stepDir } = finishedRun(t, { regrades: [passing, failing] });
  const first = regrade('--case', 'a');
  const second = regrade('--case', 'a', '--judge-model', 'opus');
  assert.equal(first.status, 0, first.report);
  assert.equal(second.status, 0, second.report);
  assert.notEqual(first.output.file, second.output.file);
  assert.equal(regradeFiles(stepDir).length, 2);
  assert.equal(JSON.parse(readText(first.output.file)).grades.verdict, 'Pass');
  const later = JSON.parse(readText(second.output.file));
  assert.deepEqual([later.grades, later.judgeModel], [withCaseText(failing), 'opus']);
  assert.equal(argAfter(fake.judgements().at(-1).args, '--model'), 'opus');
});

test('a regrade from a kit checkout with uncommitted changes names its commit and says that it does not hold them', (t) => {
  const { kit, regrade } = finishedRun(t, { regrades: [passing] });
  writeFileSync(join(kit.dir, 'uncommitted.txt'), 'a change\n');

  const result = regrade('--case', 'a');
  assert.equal(result.status, 0, result.report);
  const saved = JSON.parse(readText(result.output.file));
  assert.equal(saved.kitCommit, kit.originMain());
  assert.deepEqual(saved.warnings, [`the kit checkout has uncommitted changes: they graded, and commit ${kit.originMain()} does not hold them`]);
});
