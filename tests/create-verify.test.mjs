// aw-create-verify's public contract, the text an agent follows to write a repo's
// verify skill, and the UAT case that grades a real run of it. These tests hold
// the contract ticket #88 names. Only that UAT case proves a generated skill.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot, skillSection, textLine, textSection } from './fixtures.mjs';
import { skillDir as uatSkillDir } from './uat-fixtures.mjs';

const skillDir = join(repoRoot, 'skills/aw-create-verify');
const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
const template = readFileSync(join(skillDir, 'VERIFY-TEMPLATE.md'), 'utf8');

const introduction = skillSection('aw-create-verify', '# Create verify', '## Configuration');
const findTheApp = textSection(skill, '### 1. Find the app', { withHeading: false });
const writeTheSkill = textSection(skill, '### 3. Write the verify skill', { withHeading: false });
const runItOnce = textSection(skill, '### 4. Run it once end to end', { withHeading: false });
const templateIntro = skillSection('aw-create-verify/VERIFY-TEMPLATE.md', '# Verify <app>', '## Start');
const templateStart = textSection(template, '## Start', { withHeading: false });
const templateCleanUp = textSection(template, '## Clean up', { withHeading: false });

// A step's "Done when" line.
function doneWhen(step) {
  return textLine(step, 'Done when');
}

// The bullet of step 2 that describes this operation.
function operation(name) {
  return textLine(skill, `- **${name}:**`);
}

test('a citation is opened and confirmed before it is written, and carries the text it cites', () => {
  assert.match(introduction, /open the file and confirm the line holds what you cite/i);
  assert.match(introduction, /quoted/i);
  assert.match(writeTheSkill, /each citation in .* quotes its text/i);
  assert.match(templateIntro, /every `file:line` citation quotes the text it cites/i);
});

test('updating a verify skill re-checks the citations it keeps', () => {
  assert.match(findTheApp, /re-check every citation it keeps against its file/i);
});

test('step 4 re-reads every citation against its file before the commit', () => {
  assert.match(runItOnce, /for `file:line` citations, and re-read each one against its file/i);
  assert.match(doneWhen(runItOnce), /every citation in .* matched its file/i);
});

// The scope every copy of the citation rule names, word for word.
const everyFile = 'every file in `.claude/skills/verify-<app>/`';
const scriptsToo = `${everyFile}, \`SKILL.md\` and each helper script alike, comments included`;

test("the citation rule and its re-read cover every file in the verify skill's folder, script comments included", () => {
  for (const [where, text] of [
    ['the rule', introduction],
    ['the step 1 re-check', textLine(findTheApp, 'A repo with no runnable app')],
    ['the step 4 re-read', textLine(runItOnce, 'Before the commit')],
    ['the template', templateIntro],
  ]) {
    assert.ok(text.includes(scriptsToo), where);
  }
  for (const [where, text] of [
    ['step 3 Done when', doneWhen(writeTheSkill)],
    ['step 4 Done when', doneWhen(runItOnce)],
  ]) {
    assert.ok(text.includes(everyFile), where);
  }
});

test('Start records a process identity: the process id with its command line or start time', () => {
  for (const text of [operation('Start'), templateStart]) {
    assert.match(text, /process identity/i);
    assert.match(text, /command line or start time/i);
  }
});

// Run 20261208-aw-intake-feature: the generated start.sh recorded whatever
// listened on the port after `npm start` as its own, and stop.sh killed it.
test('Start records only the processes it launched, by the id the launch returned, never one found by its port', () => {
  for (const text of [operation('Start'), templateStart]) {
    assert.match(text, /only a process it launched, by the id the launch returned/i);
    assert.match(text, /never one found by its port/i);
  }
});

test('what a launcher spawns, such as the server under `npm start`, stops with the launcher\'s tree, not on a record of its own', () => {
  for (const text of [operation('Start'), templateStart]) {
    assert.match(text, /spawns?\b.*is not recorded on its own/i);
  }
  for (const text of [operation('Clean up'), templateCleanUp]) {
    assert.match(text, /with the processes it spawned/i);
    assert.match(text, /`taskkill \/\/T`/);
    assert.match(text, /process group/i);
  }
});

test('Clean up signals a process only when its identity matches, and reports a mismatch', () => {
  for (const text of [operation('Clean up'), templateCleanUp]) {
    assert.match(text, /signal only on a match/i);
    assert.match(text, /on a mismatch, signal nothing and report it/i);
    assert.match(text, /same kind of process id/i);
  }
});

test('the template warns that a Git Bash PID is not the PID taskkill expects', () => {
  assert.match(templateCleanUp, /`\$!` is an MSYS PID/);
  assert.match(templateCleanUp, /`taskkill` expects a Windows PID/);
});

test('neither file ties stopping a process to its port', () => {
  for (const text of [skill, template]) {
    for (const sentence of text.split(/(?<=[.:;])\s/)) {
      assert.doesNotMatch(sentence, /\b(kill|taskkill|fuser)\b.*\bport\b|\bport\b.*\b(kill|taskkill|fuser)\b/i, sentence);
    }
  }
});

test('the fix for a port in use leaves the process holding it alone', () => {
  for (const text of [operation('Diagnose'), textSection(template, '## Diagnose', { withHeading: false })]) {
    assert.match(text, /port in use leaves the process holding it alone/i);
    assert.match(text, /report what holds it and stop, or use another port where the app allows one/i);
  }
});

test('Start checks the port first and records the ports this run took', () => {
  for (const text of [operation('Start'), templateStart]) {
    assert.match(text, /checks? the port (first|before)/i);
    assert.match(text, /ports this run took/i);
  }
});

test('the end-of-run port check covers only the ports this run took', () => {
  assert.match(runItOnce, /no port this run took is still held/i);
  assert.match(runItOnce, /a dev server the user already had running does not fail the check/i);
  assert.match(templateCleanUp, /no port this run took is still held/i);
  assert.doesNotMatch(runItOnce, /no port it used/i);
  assert.doesNotMatch(templateCleanUp, /no port is still held/i);
});

test('a port held by something else, with no other port to use, stops the run', () => {
  assert.match(runItOnce, /when the port Start needs is held by something this run did not start and the app allows no other/i);
});

test('a skill that writes shell scripts gets a .gitattributes in its own folder that keeps them LF', () => {
  assert.match(writeTheSkill, /`\.claude\/skills\/verify-<app>\/\.gitattributes`/);
  assert.match(writeTheSkill, /`\*\.sh text eol=lf`/);
  assert.match(writeTheSkill, /leave its root `\.gitattributes` alone/i);
  assert.match(doneWhen(writeTheSkill), /\.gitattributes/);
});

// The judge criteria of the UAT case that grades a real run. They name the
// folder in words, not as `verify-<app>`: neither a reader nor the grader can
// tell what the placeholder stands for.
const caseScope = "every file in the verify skill's folder under `.claude/skills/`, `SKILL.md` and each helper script alike, comments included";
const caseJudges = JSON.parse(readFileSync(join(uatSkillDir, 'cases/aw-create-verify.json'), 'utf8'))
  .assertions.filter((a) => a.judge)
  .map((a) => a.judge);

test('the UAT case judges quoted citations, port handling and LF scripts on a real run', () => {
  assert.ok(caseJudges.some((j) => /citation/i.test(j) && /quot/i.test(j)), 'no judge for quoted citations');
  assert.ok(caseJudges.some((j) => /by (its )?port/i.test(j)), 'no judge for killing by port');
  assert.ok(caseJudges.some((j) => /shell script/i.test(j) && /eol: lf/.test(j)), 'no judge for LF shell scripts');
});

test("the UAT case's citation judges cover every file in the verify skill's folder, script comments included", () => {
  const citationJudges = caseJudges.filter((j) => /citation/i.test(j));
  assert.notEqual(citationJudges.length, 0, 'no judge for citations');
  for (const judge of citationJudges) {
    assert.ok(judge.includes(caseScope), judge);
  }
});

test("the UAT case's port judge covers every file in the verify skill's folder, script comments included", () => {
  const portJudges = caseJudges.filter((j) => /by (its )?port/i.test(j));
  assert.notEqual(portJudges.length, 0, 'no judge for killing by port');
  for (const judge of portJudges) {
    assert.ok(judge.includes(caseScope), judge);
  }
});

test('Diagnose and Drive use the ports Start took, so a moved app is not confused with what holds its port', () => {
  for (const text of [operation('Start'), templateStart]) assert.match(text, /Diagnose and Drive use those ports/i);
});

test('a retry stops what the failed attempt left, so a leak cannot pass as someone else\'s process', () => {
  assert.match(runItOnce, /first stop, through its process identities, anything the failed attempt left running/i);
  assert.match(runItOnce, /A port held before the first attempt's Start is not this run's/i);
});

test('the port check at Start applies only to an app that has a port', () => {
  for (const text of [operation('Start'), templateStart]) assert.match(text, /port first, where the app has one/i);
});

test('the glossary defines the terms the skill relies on', () => {
  const glossary = readFileSync(join(repoRoot, 'GLOSSARY.md'), 'utf8');
  for (const term of ['Citation', 'Process identity']) assert.match(glossary, new RegExp(`^\\*\\*${term}\\*\\*:`, 'm'), term);
});
