// A fake `gh` for the UAT tests: it records each call and prints what the
// test gave it. Not a test file itself. The tests put it on PATH as `gh` (see
// fakeGh in uat-board.test.mjs), so no test reaches GitHub.
//
// It writes down the contract with the GitHub CLI that `run.mjs board` relies
// on: `gh issue list --state open --limit 1000 --json number,title,body`, run
// in the kit checkout, prints the open issues of its repo as a JSON array of
// `{ number, title, body }`, and exits non-zero when it cannot list them.
//
// FAKE_GH_CALLS names a file it appends `{ args, cwd }` to, one JSON line per
// call. FAKE_GH_ISSUES names a file whose text it prints as the issues; without
// it, the call fails as gh does when it is not logged in.

import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_GH_CALLS) appendFileSync(process.env.FAKE_GH_CALLS, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);

const listsIssues = args[0] === 'issue' && args[1] === 'list';
if (!listsIssues || !process.env.FAKE_GH_ISSUES) {
  process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\n');
  process.exit(4);
}
process.stdout.write(readFileSync(process.env.FAKE_GH_ISSUES, 'utf8'));
