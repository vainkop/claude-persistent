# persist

A skill with a shell Stop hook, from the [`vainkop` marketplace](../../README.md). Its sibling [`persist-mod`](../persist-mod/README.md) does the same job as a mod, with a `/do` command that answers at once, a status line and a pane.

`persist` keeps a session working toward a goal until a check script passes, a deadline passes, or a turn limit is reached. The goal lives in files, so you can change it while the run is going.

The built-in `/goal` takes a fixed condition that a small model judges from the transcript. `persist` runs a command to decide, knows what time it is, and re-reads the goal as it goes.

## Read this before you use it

`persist` runs a shell script that Claude wrote, and it does not ask you first.

When you start a goal, Claude writes `check.sh`. The Stop hook then runs that script every time Claude tries to stop, with your user's rights and with no permission prompt. The skill also pre-approves the `persist.sh` commands Claude uses, including the one that runs the check.

In the default permission mode Claude asks before it writes or edits `check.sh`, so you see the script first. In `acceptEdits` mode it writes the file without a prompt, and `persist` then lets Claude run shell commands you never approved. Use it only in a project and a permission setup where that is acceptable, and read `check.sh` before you leave a run alone.

## Status

This is a new tool. The main loop has run in live sessions, and some paths have script tests only. [Tests](#tests) lists which. It has been used on macOS only.

## Install

You need `jq`. The plugin was built and tested on Claude Code 2.1.352.

```
claude plugin marketplace add vainkop/claude-persistent
claude plugin install persist@vainkop
```

Inside a session the same thing is `/plugin marketplace add vainkop/claude-persistent` and `/plugin install persist@vainkop`.

To pick up a new release:

```
claude plugin marketplace update vainkop
claude plugin update persist@vainkop
```

A session that is already running keeps the version it started with. To move it over, run `/reload-plugins` in it and then `/persist:persist continue`. The old version's hook stays registered next to the new one, and it stands down once the newer version has taken the goal over.

## Use

| You type | What happens |
|---|---|
| `/persist:persist <objective>` | Starts a goal. Add limits in plain words: `for 6h`, `max 100 turns`. Defaults are 24h and 1000 turns. |
| `/persist:persist status` | Shows status, turns used, time left, the last check result, what it is resting on, and edits to the check. |
| `/persist:persist extend [for 8h] [max 500 turns]` | Brings back a goal that ended on its deadline, its turn limit or a stall. Also gives a live goal more room. |
| `/persist:persist continue [message]` | Re-arms after `claude --resume`. Resuming drops the hook; this puts it back and passes on your message. |
| `/persist:persist off` | Stops enforcing the goal. The files stay. |

Typing `/persist` is enough to find it in the menu.

To change direction mid-run, type the change. Claude edits `GOAL.md`, edits `check.sh` if the acceptance changed, logs it under Goal changes and keeps going. You can also edit the files yourself.

To stop a run by hand, press `Esc` and then run `/persist:persist off`.

For an unattended run:

```
claude -p '/persist:persist <objective> for 8h' --permission-mode auto \
  --output-format stream-json --verbose
```

The run ends when the goal is met, a limit is hit, or Claude needs you. To carry on after it asked a question:

```
claude --resume <session-id> -p '/persist:persist continue <your answer>'
```

## How it works

Loading the skill registers a Stop hook for that one session. Other sessions are not affected. The hook is gone when you exit, `/clear` or resume.

State is in `<project>/.persist/<session-id>/`:

| File | Purpose |
|---|---|
| `GOAL.md` | Objective, Acceptance, Non-goals, Constraints. Edit it to steer. Keep the four headings: the hook reads them by name. |
| `check.sh` | The acceptance check. Exit 0 means the goal is met. Runs from the project root. |
| `check.armed.sh` | The first version of `check.sh` the hook saw. Compare it with `check.sh` to see what changed. |
| `PROGRESS.md` | Done, Next, Assumptions, Dead ends, Goal changes. |
| `state.json` | Status, deadline, turn count, limits and counters. |
| `hook.log` | One line per stop: time, decision, turn, check exit code, every background task seen. |
| `BLOCKED.md` | Written by Claude when it needs you. Becomes `BLOCKED.last.md` once the hook has seen it. |

In a git repository `.persist/` is added to `.git/info/exclude`, so it stays out of commits.

Each time Claude tries to stop, the hook goes through these steps in order:

1. `BLOCKED.md` exists: let it stop, keep the goal armed.
2. Run `check.sh` (time limit 600s). Exit 0: mark the goal `met`, let it stop.
3. Deadline passed, or turn limit reached: mark it, let it stop.
4. A wake-up is scheduled, or a background agent is working: let it rest. No tokens are used until it wakes. After 30 minutes of unbroken rest it forces one check-in turn, then rests again.
5. The check output, `PROGRESS.md` and the working tree have not changed for 15 forced turns in a row: mark the goal `stalled`, let it stop. A warning goes to Claude at 5.
6. Otherwise block the stop and send back the last 40 lines of the check output.

A forced turn tells Claude:

- every time, the check result, the turn count, the time left, and that the limits in `GOAL.md` and any denied permission outrank the goal;
- on the first forced turn, every fifth turn, after `GOAL.md` changed, and on a check-in, the Objective, Constraints and Non-goals, read back from `GOAL.md`;
- when `check.sh` changed since the last stop, that only you decide what counts as done.

Every ending has a headline in capitals. When the goal is met you get `PERSIST: GOAL MET`, then the objective, the forced turns and time taken, the Done lines from `PROGRESS.md`, and a `WARNING` line if `check.sh` was edited during the run or never failed (a check that never failed may test nothing). Claude's own last message starts with `GOAL MET` and gives three lines: Changed, Proof, Left open. The other endings read `PERSIST: GOAL NOT MET - DEADLINE REACHED`, `- TURN LIMIT REACHED`, `- STALLED`, and `PERSIST: PAUSED - CLAUDE NEEDS YOU` with the question.

A forced turn shows a stop hook notice in the terminal. This is expected: it is how Claude Code reports that a hook blocked a stop.

These numbers are in `state.json` and can be edited while the run is going: `rest_max` (seconds, 1800), `stall_warn` (5), `stall_stop` (15), `review_every` (5), `check_timeout` (600, at most 840), `deadline` (epoch seconds), `max_turns`.

## Why it is built this way

A command decides when the goal is met, because agents misjudge their own progress. In one study of agent loops the agent reported progress on every cycle while 56% of cycles had no real gain ([arXiv 2607.25152](https://arxiv.org/abs/2607.25152)). In another, requiring evidence before a stop took premature stops from 40/66 to 0/66 ([arXiv 2608.23623](https://arxiv.org/abs/2608.23623)).

The hook reads the limits back in its own message. "Keep going" pressure raised rule violations from 32.2% to 43.6% across 12 models, and rules stated in the conversation were broken far less often than rules left in a document ([Unfinished-Bench](https://arxiv.org/html/2611.17460v1)). The skill also tells Claude that the goal never outranks its limits.

The full goal comes back only on the first, review, changed-goal and check-in turns. A reminder on every turn turns into noise, and agents start looping on it ([arXiv 2603.05344](https://arxiv.org/html/2603.05344v2)).

A run with no progress is paused. Runaway token spend is a common complaint about agent loops, and a review of the practitioner literature found no systematic evidence for the benefits people claim ([arXiv 2608.21884](https://arxiv.org/abs/2608.21884)).

While a session waits on CI or a subagent, the hook lets it rest and checks in only after a long rest.

State lives in files, as it does in Anthropic's long-running harness, which restarts with a fresh context around a feature list, a progress file and git ([post](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents), [code](https://github.com/anthropics/claude-quickstarts/tree/main/autonomous-coding)). `persist` keeps one session, so you can steer it while it runs.

## Limits

- `check.sh` runs after every turn, with your user's rights and without a permission prompt. Read it before you leave a run alone.
- The hook counts and reports edits to `check.sh`. It does not prevent them.
- Permissions do not change. For a hands-off run, pair it with auto mode or a sandbox.
- The stall check needs `PROGRESS.md` to be kept current. A run that makes progress only outside the project folder, without logging it, can be paused as stalled. `/persist:persist extend` resumes it.
- A task counts as working unless its status is one of: idle, completed, done, finished, failed, error, stopped, killed, cancelled, exited. Claude Code 2.1.351 reports every teammate as `running`, the ones its own screen shows as idle included, so the hook cannot tell them apart. For teammates the check-in turn every 30 minutes is what keeps a session from resting for good. `hook.log` shows what was reported.
- The check-in only happens when something wakes the session. If nothing ever wakes it, no hook runs.
- A background shell command alone does not count as resting, because a dev server never exits. Claude has to schedule a wake-up to wait.
- Any scheduled task in the session counts as a wake-up, a `/loop` included.
- Claude Code ends a turn after 8 forced continuations in a row with no tool call between them. That is its own guard against loops.
- After a compaction Claude Code re-attaches the skill text by itself.

## Tests

From the repository root:

```
bash tests/run.sh
```

The suite has 177 checks for the scripts. They cover the hook's decisions, the timeout, the limits, resting, stalls, edits to the check, `extend`, the log, upgrades, odd output and state files with missing fields.

Live headless sessions on Claude Code 2.1.352 covered a forced turn that ends in `met`, a forced turn that reads back the objective and a stated limit, a mid-run change of goal, the `BLOCKED.md` pause, resume with `continue`, resting on a running background subagent until it finished, and the closing message.

One long interactive session with background teammates, on Claude Code 2.1.351, covered resting on teammates, the check-in turn after a long rest, a pause, forced turns and a met goal.

The deadline, the turn limit, the review turn, the stall pause, `extend` and a mid-session upgrade have script tests only.

## Releases

`version` in `plugins/persist/.claude-plugin/plugin.json` pins what an installed copy runs. A push without a version bump does not reach installed copies.

1.0.0 is the first release.

## Remove

```
claude plugin uninstall persist@vainkop
claude plugin marketplace remove vainkop
```

## License

MIT. See `LICENSE` in the repository root.
