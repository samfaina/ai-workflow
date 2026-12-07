// A fake `gh` for the UAT tests: it records each call and answers as the
// GitHub CLI does, from what the test gave it. Not a test file itself. The
// tests put it on PATH as `gh` (see fakeGh in uat-fixtures.mjs), so no test
// reaches GitHub.
//
// It writes down the contract with the GitHub CLI that `run.mjs board` relies
// on, every call run in the queue's worktree or the kit checkout, whose remote
// names the repo:
//
// - `gh issue list --state open --limit 1000 --json number,title,body` prints
//   the open issues of the repo as a JSON array of `{ number, title, body }`.
// - `gh issue create --title <title> --body-file -` reads the issue's body on
//   stdin, opens the issue, and prints its URL, ending `/issues/<number>`.
// - `gh issue comment <number> --body-file -` reads the comment on stdin,
//   adds it to that issue, and prints the comment's URL.
// - `gh pr create --base <branch> --head <branch> --title <title> --body-file -`
//   reads the pull request's body on stdin, opens it, and prints its URL,
//   ending `/pull/<number>`.
//
// Each exits non-zero when it cannot do so, with why on stderr.
//
// FAKE_GH_CALLS names a file it appends `{ args, cwd, stdin }` to, one JSON
// line per call, `stdin` being the body a create or a comment read, or null.
// FAKE_GH_ISSUES names a file whose text it prints as the issues; without it,
// every call fails as gh does when it is not logged in. Issues and pull requests share
// their numbers, as on GitHub: the first one a create opens is 100, the next
// 101, and so on, counted from the calls file.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const fail = (message, code = 1) => {
  process.stderr.write(`${message}\n`);
  process.exit(code);
};
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const command = args.slice(0, 2).join(' ');
const reads = ['issue create', 'pr create', 'issue comment'].includes(command);
const stdin = reads && valueOf('--body-file') === '-' ? readFileSync(0, 'utf8') : null;

const callsFile = process.env.FAKE_GH_CALLS;
const earlierCreates = callsFile && existsSync(callsFile)
  ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((call) => ['issue create', 'pr create'].includes(call.args.slice(0, 2).join(' '))).length
  : 0;
if (callsFile) appendFileSync(callsFile, `${JSON.stringify({ args, cwd: process.cwd(), stdin })}\n`);

if (!process.env.FAKE_GH_ISSUES) fail('To get started with GitHub CLI, please run:  gh auth login', 4);
const number = 100 + earlierCreates;
if (command === 'issue list') {
  process.stdout.write(readFileSync(process.env.FAKE_GH_ISSUES, 'utf8'));
} else if (command === 'issue create') {
  if (!valueOf('--title') || stdin === null) fail('fake gh: issue create takes --title and --body-file -');
  process.stdout.write(`https://github.com/uat/scratch/issues/${number}\n`);
} else if (command === 'issue comment') {
  if (!/^\d+$/.test(args[2] ?? '') || stdin === null) fail('fake gh: issue comment takes the issue number and --body-file -');
  process.stdout.write(`https://github.com/uat/scratch/issues/${args[2]}#issuecomment-1\n`);
} else if (command === 'pr create') {
  if (!valueOf('--base') || !valueOf('--head') || !valueOf('--title') || stdin === null) fail('fake gh: pr create takes --base, --head, --title and --body-file -');
  process.stdout.write(`https://github.com/uat/scratch/pull/${number}\n`);
} else {
  fail(`fake gh: no ${command}`);
}
