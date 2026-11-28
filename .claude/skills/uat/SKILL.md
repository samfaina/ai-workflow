---
name: uat
description: "Conduct a UAT run of the aw- skills from this session: restore each UAT case into a working copy, watch the person's separate Claude Code session through its log, propose each answer, and grade the step when the person says hecho. Run with the path of the scratch app's clone, or a run folder to resume."
disable-model-invocation: true
---

# UAT conductor

A person runs each **UAT case** in its own fresh Claude Code session. You are the **UAT conductor**: a second session that prepares the step, watches that session's log, proposes answers and grades the result. This chat is the only interface. You never type into the case session, and you never write to the source repo.

Every command below is `node <this skill>/scripts/<script> <mode> --run <run>` for `run.mjs`, and `--step <stepDir>` for `reader.mjs`. Both print JSON. Speak to the person in their language.

## Start

The argument is a run folder to resume, or the path of the scratch app's clone. The clone may also be in `UAT_SOURCE`. Its path stays out of this repo: never write it to a committed file.

- **A folder holding `state.json`:** resume it. `next` returns the first step without a result, and a step already under way comes back with `resumed: true`, its working copy untouched.
- **A clone:** ask the person where to create the run, and suggest `<UAT_TARGET>/<yyyymmdd>` when `UAT_TARGET` is set, or `~/aw-uat/<yyyymmdd>` in their home folder. It must be a new folder with a short path, outside any repo. Then `init --run <that folder> --source <clone>`; `init` without `--run` creates `<UAT_TARGET>/<yyyymmdd>` and prints it as `run`. `--cases a,b` runs a subset, and a `--cases` list after the clone, as `status` gives for an assisted group, is the one to pass. It records this checkout's commit as the one the run tests. On Windows it refuses without PowerShell 7.3 or later (`pwsh`), before it creates the run: show the person its message, which names the install command. When it prints a `warning`, show it to the person: this checkout has uncommitted changes, so the recorded commit is not exactly the code the run tests.
- **Neither reachable:** stop and ask. The run needs this machine's clone.

When the person asks what to run next, run `run.mjs due` or `run.mjs status`, which take no `--run`. `due` lists each **Due UAT case** with its reason, the **UAT batches** with the `--cases` list that starts each one's run, and apart from them the assisted cases, grouped the same way, each with its reason. Each batch or group goes in a run folder of its own. Before a release, run `run.mjs due --release` instead: it also lists every case with no pass since the latest `vX.Y.Z` tag, and the release waits until it lists nothing. `status` prints the same batches and reasons as `due --release`, as Markdown: the progress and the release gate, each batch in run order with whether it needs `UAT_GH_TOKEN` and, for a case that did not pass, the date and issue of its last run, its open "UAT batch N" issue and its `auto` line, the assisted cases, grouped as batches are, with their `/uat` line, and the passes. With `--json` it prints the same as data, the state the Markdown is rendered from. Give it `--issues <file>`, the output of `gh issue list --state open --limit 1000 --json number,title,body`, to find each batch's issue (without `--limit`, gh lists only 30): an open issue whose title starts "UAT batch" and whose body holds the batch's `--cases` list on a line of its own or after `--cases`. A workflow rebuilds the `uat:status` issue from it on every push to `main`, so the person can read the same there.

The same state can be followed on the **UAT board**, which the person starts in a terminal when they want it, never from this session, since it serves until stopped: `run.mjs board`, which takes no `--run`, listens on the loopback address only, on `--port <n>` or a free port, and prints its address, to open in any browser, Orca's included. It only reads: it starts no run and writes nothing, so starting an unattended run from it is not there yet. Its page shows what `status` shows, every due batch in run order with why each case is due, the progress toward the release gate, whether each batch needs `UAT_GH_TOKEN`, the date and issue of the last run of a case that did not pass, the assisted cases grouped as batches are, and each batch's `/uat` line with a button to copy it, naming the clone in `UAT_SOURCE` when it is set. It finds each batch's open "UAT batch N" issue itself, with `gh issue list --state open --limit 1000 --json number,title,body` in this checkout at most once a minute, a read only, and says so when `gh` cannot list them. It also shows every run under way in `UAT_TARGET`, a run folder with a case left without a result, case by case: the case it is on, the verdicts so far and the cases left. It works with no run folder in `UAT_TARGET` and no entry in the ledger.

A batch can also run as an **Unattended run**, which the person starts in a terminal, never from this session: `run.mjs auto --run <run> --source <clone> --cases a,b`, or `auto --run <run>` to resume one. The **UAT driver** runs each case in `claude -p` with the kit loaded from this checkout and its permission prompts answered by the **Permission host**. It answers each `AskUserQuestion` through a `PreToolUse` hook, with this run's option labels or a drift answer it records in the case file, ends the step at a stop point, and replies to prose turns, all by [ANSWERING.md](ANSWERING.md). Before the first case it checks, in a session it stops before anything reaches the model, that the hook and the permission host are live, and stops when they are not. Your own hooks and plugins load in each case session too, so a hook of yours that answers or denies `AskUserQuestion` first changes what a case sees. It grades each step by [GRADING.md](GRADING.md) with Sonnet unless `--judge-model` names another model. It skips assisted cases, which stay due, and refuses to start while `ANTHROPIC_API_KEY` is set, and on Windows without PowerShell 7.3 or later (`pwsh`), since the agent under test would otherwise run its PowerShell commands in Windows PowerShell 5.1. It paces on the plan's quota by the rate-limit readings in each case session's stream, before each case and each turn: when the five-hour window is over `--max-five-hour` it waits until the window resets, and when the weekly window is over `--max-weekly`, or a turn ends in a rate-limit error, it stops, and `auto --run <run>` resumes it, starting a step left without a result again from its restore point. Both thresholds are percents, passed as those flags or as `UAT_MAX_FIVE_HOUR` and `UAT_MAX_WEEKLY`; without them it refuses to start, since no default figure is committed. Each case's readings stay in its step folder, in `quota.json` beside the session streams they came from, and no utilization figure reaches the summary, the review or the ledger. A case may write to GitHub only on the scratch repo, with the token in `UAT_GH_TOKEN`, without which the driver refuses a batch whose cases run `gh` or reach GitHub, and it runs each case's `cleanup` lines once the step is graded ([CASE-FORMAT.md](CASE-FORMAT.md)). It finishes by writing the report as below, and its review is what the person reads before committing the ledger.

The due batches can all run as the **UAT queue**, which the person starts in a terminal, never from this session: `run.mjs queue`, which takes no `--run`. It needs the clone in `UAT_SOURCE` or `--source <clone>`, `UAT_TARGET`, and both quota thresholds, as `auto` does: `--max-five-hour` and `--max-weekly`, or `UAT_MAX_FIVE_HOUR` and `UAT_MAX_WEEKLY`. Without the thresholds it refuses to start. It runs from a worktree of its own, `<UAT_TARGET>/worktree`, created on first use and brought to `origin/main` on the branch `uat/queue` before each start, so it never tests this checkout's branch or uncommitted changes, and it leaves this checkout untouched. It runs each batch `status` lists, in that order, one after another, as an unattended run with the `auto` of the worktree. Each batch gets a run folder of its own under `UAT_TARGET`, named from the date and the batch's first case, `<yyyymmdd>-<case>`, with `-2`, `-3` and so on after a run of the same batch that day. Each run folder holds `run.log`, the run's output, and `launch.json`, how its run was started (`by`, `ref`, `commit`) and the process that holds it. A run counts as under way only while that process is alive, so a run whose process died blocks nothing. The queue stops at the first run that does not finish, and prints each run with its folder, log, exit code and whether it was resumed, and as `passedOver` each batch it passed over and why. It refuses to start while another unattended run it started is under way, and names that run, and while another queue holds `UAT_TARGET` through `queue.json` there, which counts only while that queue's process is alive. A run started by hand with `auto` keeps no launch record, so it does not stop the queue: start none while the queue runs. It also refuses while an **Unreviewed run** exists: a run folder in `UAT_TARGET` whose report has run, so that it holds `summary.md`, and whose ledger change is not on `origin/main`, and it names each one. A run whose ledger change is not to be reviewed stops blocking once its run folder is moved out of `UAT_TARGET`. The ledger and drift changes of its runs accumulate in the worktree: check the grades in each run's review, commit the changes there on `uat/queue`, and open the pull request from that branch. Once it merges, the queue starts again. It never writes to the tracker, since it runs no `gh` command of its own.

The queue starts no new case once its cut-off has passed, given as `--cut-off <hh:mm>`, a local time of day: the occurrence of that time nearest to the queue's start, so a queue started at 23:00 with `06:00` runs until the next morning, and one started at 07:00 starts nothing. It also starts no new case while a stop request exists, the file `stop-request.json` in `UAT_TARGET`, which the board will write. Both are checked before each case, by the queue and by each `auto` it starts, which takes them as `--until <time>` and `--stop-file <file>`, and they end a wait for the five-hour window before a case too: the case under way finishes, and its run is left under way, without its report, and the queue ends with `cut-off` or `stop-requested`. A stop request is for the queue under way: the queue deletes one left from before when it starts, and the one it honoured when it ends. A run the queue started that was cut short before its report, by the cut-off, a stop request, the weekly threshold or a crash, is not an unreviewed run: the next queue resumes it first, from its restore point, before it starts another batch. It resumes it in its worktree at the new `origin/main`, so a case file changed on `main` meanwhile is the one the rest of that run reads, while the ledger records each case with the fingerprint and commit it ran at. A run cut short that holds a case no case file on `main` holds any more cannot resume: the queue passes over it, names it, and runs its cases that are still due in a run folder of their own, until its folder is moved out of `UAT_TARGET`. It passes over a batch whose last run did not pass, as `failedRun` in `status --json` names it, until that run is retried or the fingerprint of one of the cases it ran differs from the one in its ledger entry. A commit to `main` alone does not make it eligible, since a fix in a kit skill changes no fingerprint: `run.mjs retry --run <run>` records the retry, as `retry.json` in that finished run's folder, outside this repo. A retry counts for that run alone, so a batch that fails again waits for a retry of its own. The queue passes over the assisted cases too, which only run with a person.

The **Windows Task Scheduler** starts the queue each night. Create the task once, from a terminal, with the path of this checkout and of `UAT_TARGET` filled in, and a cut-off no later than 06:00:

```text
schtasks /create /tn "UAT queue" /sc daily /st 01:00 /f /tr "cmd /c node <checkout>\.claude\skills\uat\scripts\run.mjs queue --cut-off 06:00 >> <UAT_TARGET>\queue.log 2>&1"
```

Write a path holding spaces as `\"<path>\"` inside `/tr`, whose whole command must stay within 261 characters. `schtasks` has no option that lets the task wake the machine, nor one that runs it on battery, so allow both with this line in PowerShell: `$task = Get-ScheduledTask -TaskName 'UAT queue'; $task.Settings.WakeToRun = $true; $task.Settings.DisallowStartIfOnBatteries = $false; $task.Settings.StopIfGoingOnBatteries = $false; Set-ScheduledTask -InputObject $task`. Waking also needs wake timers allowed in the power plan's sleep settings. The task runs as the person, while they are logged on, and reads these user environment variables, set once with `setx <name> <value>` or in the Environment Variables dialog, then logging off and on again so that the task sees them: `UAT_SOURCE`, the scratch app's clone; `UAT_TARGET`, where the run folders and the queue's worktree go; `UAT_GH_TOKEN`, the token limited to the scratch repo; and `UAT_MAX_FIVE_HOUR` and `UAT_MAX_WEEKLY`, the quota thresholds. The token lives only there: never put it in a file in this repo, nor in the task's command line. The dialog keeps it out of the shell's history, which `setx` does not.

Done when `next` can run against a run folder.

## Each step

### 1. Prepare

Run `next`.

- `ready`: give the person `paste.shell` to run in a terminal, then `paste.command` to type in Claude Code, and list `answers` and `turns` so they know what is coming. Tell them to type `hecho` here when the step is over. Its `claude` loads the kit from this checkout with `--plugin-dir`, so the case runs the code under test: never have the person install the plugin or run `/aw-setup` to make a skill appear.
- `blocked`: the case needs the restore point of `needs`, which did not pass. Ask whether to `skip --reason <text>` it, then run `next` again.
- `done`: go to **Finish**.

Done when the person has the commands, and the first watch is running.

### 2. Watch

Run `reader.mjs watch --step <stepDir>` in the background, so you are woken when it exits. Launch a new one after handling each report, until the person types `hecho`. It remembers what it already reported.

| `status` | What to do |
| --- | --- |
| `question` | Show every question as asked, with its options and your proposed answer (step 3). |
| `turn_end` | The agent is waiting. Propose the next reply (step 3). |
| `ambiguous` | Show the `candidates` and ask which session is the step's. Then `reader.mjs pick --step <stepDir> --session <id>`. |
| `timeout` | Say nothing is happening yet, and launch another watch. |

Exit code 3 means Claude Code changed its log format. Stop and report the file named in stderr: grading a log the reader cannot read proves nothing.

When a `turn_end` follows a turn that has `assertions` in the case, run `check --turn <n>` (counting from 1) before proposing the next reply, and report the result. A later edit can overwrite what that turn left.

### 3. Propose answers

Read [ANSWERING.md](ANSWERING.md) and follow it for each question and turn end, with the case's `answers` and `turns`. Show the person each proposal with its reason, and a drift answer marked as drift. At a stop point, propose that the person type `hecho` here instead of answering, so the step ends where an unattended run ends it.

Once the person has answered a drift question, record it with the three values ANSWERING.md gives: `drift --when <when> --intent <intent> --reason <reason>`.

Done when every question and turn end got a proposal.

### 4. Wait for `hecho`

The person types the answers in the case session. If they type `pregunta`, run `reader.mjs peek --step <stepDir>` and show what it finds: this is the fallback for a watcher that missed something.

When a step has to start over, such as when the case session went off course or the run resumed a step cut short, ask the person to close the case session, then run `reset --case <id>` and go back to step 1 with `next`. It discards the step's working copy, its result, the session picked for it and the restore point it left, so the step comes back fresh from the **UAT restore point** it starts from instead of resumed. A session cannot be replayed half-way, so for a case that `continues` one it also resets the earlier cases back to the one that restored the working copy, and every other case that has started in that working copy: name every case it lists to the person, since each runs again.

### 5. Grade

Run `check`, then `reader.mjs summary --step <stepDir>`. Read [GRADING.md](GRADING.md) and grade the step by it, from the assertion results, the summary, the working copy and the case's `judge` criteria.

Done when every assertion and criterion has its result and evidence.

### 6. Save

Write the grades to a file in the run folder, in the shape [GRADING.md](GRADING.md) gives, and `record --grades <file>`. A passed step leaves a **UAT restore point** and a copy of `.aw/`. When a step did not pass and later cases depend on its state, ask the person whether to go on from it: add `--keep-point yes` only if they say so.

Show the verdict with its evidence per criterion, then go back to step 1.

## Finish

Run `report`, adding `--issue <n>` when the person names the issue that reports this run. It writes `summary.md` in the run folder, one line per case, and `review.md` beside it: each case's verdict and line, its assertions, every criterion with its result and evidence, and the findings, for the person to check the grades against. It also updates the **UAT ledger**, `ledger.json` beside this skill. Each case with a result gets an entry with its verdict, the commit of this checkout when its result was recorded, the run's date and the issue. The entry also holds a fingerprint of the case and the fixtures it copies as they were when its result was recorded, so the drift this run added counts as part of the case, and a change to it after it ran, as a run resumed after a pull reads, still makes it due. A skipped case keeps the entry it had. Show the summary to the person. The ledger and the case files changed by drift are the only changes to this repo: tell them to check the grades in the review, then review both and commit them together, in the pull request that closes the batch issue.

Then offer to clean up, and run `clean` only if the person says yes. It deletes the working copies, the restore points and the case sessions' logs in `~/.claude/projects`, and keeps `summary.md`, `review.md`, `results/` and `state.json`. Name any case that did not pass first, since whoever investigates it will lose its working copy and log. If it reports a folder it could not delete, ask them to close the case sessions still open and run it again.

To change or add a case, read [CASE-FORMAT.md](CASE-FORMAT.md).
