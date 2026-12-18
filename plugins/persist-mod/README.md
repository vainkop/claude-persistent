# persist-mod

A [mod](https://code.claude.com/docs/en/plugins/mods/overview.md) for Claude Code, from the [`vainkop` marketplace](../../README.md).

`persist-mod` keeps a session working toward a goal until a check script passes, a deadline passes, or a turn or token limit is reached. The goal lives in files, so you can change it while the run is going.

The built-in `/goal` takes a fixed condition that a small model judges from the transcript. `persist-mod` runs a command to decide, knows what time it is, and re-reads the goal as it goes.

A mod's code runs inside Claude Code, so this one has a `/do` command that answers at once, a line under the prompt, and a pane beside the transcript. Its sibling [`persist`](../persist/README.md) does the same job as a skill with a shell Stop hook, for setups where mods do not load.

## Read this before you use it

`persist-mod` runs a shell script that Claude wrote, and it does not ask you first.

When you start a goal, Claude writes `check.sh`. The mod then runs that script every time Claude finishes a turn, with your user's rights and with no permission prompt. A process a mod starts also runs outside the Bash sandbox, if you use one.

In the default permission mode Claude asks before it writes or edits `check.sh`, so you see the script first. In `acceptEdits` mode it writes the file without a prompt, and `persist-mod` then runs shell commands you never approved. Use it only in a project and a permission setup where that is acceptable, and read `check.sh` before you leave a run alone.

A mod is code that runs with your permissions. To see what this one hooks and calls before you install it, clone the repository and run `claude plugin validate plugins/persist-mod`.

## Status

This is a new tool. The main paths have run in live sessions, and some have automated tests only. [Tests](#tests) lists which. It was built and tested on Claude Code 2.1.352 on macOS. Mods need 2.1.287 or later in the terminal; older builds were not tried.

Where an organization manages Claude Code, an administrator can stop mods that users install. `/plugin` shows a line such as `1 mod active · persist-mod` when it loaded. If mods are off for you, use the `persist` plugin.

## Install

```
claude plugin marketplace add vainkop/claude-persistent
claude plugin install persist-mod@vainkop
```

Inside a session the same thing is `/plugin marketplace add vainkop/claude-persistent` and `/plugin install persist-mod@vainkop`.

To pick up a new release:

```
claude plugin marketplace update vainkop
claude plugin update persist-mod@vainkop
```

A session that is already running needs `/reload-plugins` after that.

To try it from a clone without installing:

```
claude --plugin-dir /path/to/claude-persistent/plugins/persist-mod
```

The check runs with `bash`. In a git repository `persist-mod` also calls `git`. Nothing else is needed.

## Use

| You type | What happens |
|---|---|
| `/do <objective>` | Starts a goal. Add limits in plain words at the end: `for 6h`, `max 100 turns`, `max 2m tokens`. Defaults are 24h and 1000 turns, with no token limit. While a goal is active this is refused, so a typo cannot replace it: run `/do off` first. |
| `/do` | Shows the status and opens the pane. If the pane cannot be drawn, the answer says why. |
| `/do status` | Status, turns used, time left, tokens, the last check result, what it is resting on, and edits to the check. |
| `/do check` | Runs `check.sh` now and prints its output. |
| `/do continue [message]` | Sends Claude back to the goal after a pause, after `/do off`, or in a resumed session. Passes on your message. |
| `/do extend [for 8h] [max 500 turns] [max 1m tokens]` | Brings back a goal that ended on a limit or a stall. Also gives a live goal more room. |
| `/do limits [on\|off]` | Shows whether the goal's limits are added to agent briefs, and the counts. `on` and `off` turn the adding on or off. See [Limits in agent briefs](#limits-in-agent-briefs). |
| `/do off` | Stops holding the session. The files stay. |

The command itself answers at once, with no Claude turn, even while Claude is working. Starting, continuing or extending a goal then sends Claude a prompt.

If another plugin, or a later Claude Code, already has a `/do` command, the mod registers `/persist-mod` in its place and says so in the transcript when the session starts. Its messages then name that command.

To change direction mid-run, type the change. Claude edits `GOAL.md`, edits `check.sh` if the acceptance changed, logs it under Goal changes and keeps going. You can also edit the files yourself.

To stop a run by hand, press `Esc` and then run `/do off`. After `Esc`, Claude Code holds prompts from plugins until you type something, so a goal you leave on goes on after your next message.

### What you see

- A line under the prompt, for example `persist-mod: active · turn 3/1000 · 22h 10m left · check exit 1`.
- A pane with the limits, buttons to run the check, turn the goal off, continue or extend, then the objective, the end of the last check output, and the Next and Done lists from `PROGRESS.md`. Its text is wrapped to the pane's width and fitted to its height, and what does not fit ends in `…`. **Show all** draws everything whole: give the pane the keyboard (click it, or press Ctrl+X then Tab), press `a`, and scroll with the arrow or page keys. `a` again goes back. `/do` opens the pane.
- Each time the check fails at the end of a turn, a prompt marked as coming from the persist-mod plugin, with the check output.
- When a run ends or pauses, a boxed message in the transcript with a headline in capitals, a toast, and a notification through your terminal's notification channel if you have one set.

## How it works

When a turn of the main conversation ends, the mod runs `check.sh`. If the goal is not met and no limit is reached, it submits the next prompt itself, and Claude carries on. A session with no goal is not touched.

The `persist` skill blocks the stop with a Stop hook. A mod can hook that event too, but where an organization manages Claude Code a built-in guard passes over that hook in mods that users install, so `persist-mod` does not rely on it.

Claude gets three tools while a goal is active:

- `mcp__persist-mod__brief` returns the objective and the rules of the run. The first prompt asks Claude to call it, and the transcript shows it as one tool row you can open.
- `mcp__persist-mod__check` runs `check.sh` the way the mod does and returns the output.
- `mcp__persist-mod__rest` tells the mod that Claude is waiting on outside work for some minutes. The mod wakes the session when the time is up, and no tokens are used until then.

State is in `<project>/.persist/<session-id>/`:

| File | Purpose |
|---|---|
| `GOAL.md` | Objective, Acceptance, Non-goals, Constraints. Edit it to steer. Keep the four headings: the mod reads them by name. |
| `check.sh` | The acceptance check. Exit 0 means the goal is met. Runs from the project root. |
| `check.armed.sh` | The first version of `check.sh` the mod saw. Compare it with `check.sh` to see what changed. |
| `PROGRESS.md` | Done, Next, Assumptions, Dead ends, Goal changes. A heading may carry a note after its name, as in `## Next (20:05Z)`. |
| `state.json` | Status, deadline, limits, counters, and the last closing message. |
| `hook.log` | One line per decision: time, decision, turn, check exit code, the background agents that were working. |
| `BLOCKED.md` | Written by Claude when it needs you. Becomes `BLOCKED.last.md` once the mod has seen it. |

In a git repository `.persist/` is added to `.git/info/exclude`, so it stays out of commits.

Each time a turn ends, the mod goes through these steps in order:

1. `BLOCKED.md` exists: pause, keep the goal armed.
2. Run `check.sh` (time limit 600s). Exit 0: mark the goal `met`.
3. Deadline passed, or the turn or token limit reached: mark it and stop.
4. Claude asked for a rest, or a background agent is working: rest. After 30 minutes of unbroken rest it forces one check-in turn, then rests again.
5. The check output, `PROGRESS.md` and the working tree have not changed for 15 forced turns in a row: mark the goal `stalled` and stop. A warning goes to Claude at 5.
6. Otherwise send Claude back with the last 40 lines of the check output.

A turn that ends on an API error is retried after 2 minutes, then 5, 15, 30 and 60 minutes twice, and after the seventh error in a row the run pauses. When the error comes with a usage window that is used up (the five-hour or the weekly one), the mod waits until that window resets and then goes on, and counts no error. A turn the model refused pauses the run at once. A turn you interrupted is left alone.

The prompt that sends Claude back holds:

- every time, the check result, the turn count, the time left, and that the limits in `GOAL.md` and any denied permission outrank the goal;
- on the first forced turn, every fifth turn, after `GOAL.md` changed, and on a check-in, the Objective, Constraints and Non-goals, read back from `GOAL.md`;
- when `check.sh` changed since the last turn, that only you decide what counts as done.

Every ending has a headline in capitals. When the goal is met you get `PERSIST: GOAL MET`, then the objective, the forced turns, time and tokens, the Done lines from `PROGRESS.md`, and a `WARNING` line if `check.sh` was edited during the run or never failed (a check that never failed may test nothing). Claude's own last message starts with `GOAL MET` and gives three lines: Changed, Proof, Left open. The other endings read `PERSIST: GOAL NOT MET - DEADLINE REACHED`, `- TURN LIMIT REACHED`, `- TOKEN LIMIT REACHED`, `- STALLED`, and `PERSIST: PAUSED - CLAUDE NEEDS YOU` with the question.

These numbers are in `state.json` and can be edited while the run is going: `rest_max` (seconds, 1800), `stall_warn` (5), `stall_stop` (15), `review_every` (5), `check_timeout` (600 at most), `deadline` (epoch seconds), `max_turns`, `max_tokens`.

### Limits in agent briefs

A subagent or a teammate that Claude starts does not see `GOAL.md`. It knows the goal's limits only if Claude puts them in its brief. The rules of the run ask Claude to do that on a line of the brief that starts with `Limits:`, or to write `Limits: none` when no limit touches the task. The review turn repeats it.

While a goal is active, the mod looks at the brief of each agent Claude asks to start:

- A brief with a `Limits:` line goes out as Claude wrote it. The line may start with `-`, `*`, `+`, `>`, a number such as `1.` or `2)`, or bold, and the word is written `Limits:` or `LIMITS:`. A lowercase `limits:` and any line inside a fenced code block do not count, because they are most often a key in a config file.
- A brief with no such line gets a block at its end: the Constraints and Non-goals from `GOAL.md`, up to 1200 and 600 characters cut at whole lines, a pointer to the full file when lines were left out, and a note that the limits bind the agent too.
- A resumed agent, a fork and a workflow agent are left alone, and so is a brief that already holds the block.
- With `/do limits off`, or while `GOAL.md` has no Constraints or Non-goals, a brief with no `Limits:` line also goes out as written.

The mod reads `GOAL.md` again after each turn and every 30 seconds, so an edit reaches new briefs within that time. `/do limits on` turns the adding back on. A goal started with a version before 1.1.0 keeps the adding off until you run `/do limits on`, and its briefs are still counted. With no goal, or a goal that is off, over or held by the `persist` skill, the mod does not touch the spawn and counts nothing.

The mod counts each brief when it sees the spawn, so a spawn that another hook refuses afterwards is still counted. The counts are written to `state.json` when persist evaluates a turn and when the goal is turned off: `briefs_named` (Claude wrote a `Limits:` line), `briefs_added` (the mod added the block), `briefs_bare` (no line and nothing added), `briefs_skipped` (left alone), and `briefs_missed`. The last counts briefs that got the block but reached their agent without it, as the agent's first turn shows. A first turn that starts with no text says nothing about the brief and is not counted. `brief_limits` is the on or off setting. `/do status` shows a `briefs:` line and the pane a `briefs:` row once any brief was counted, and `/do status` adds a `WARNING` line when `briefs_missed` is above 0. A new goal starts the counts at 0, and `/clear` drops the ones not yet written.

## Why it is built this way

A command decides when the goal is met, because agents misjudge their own progress. In one study of agent loops the agent reported progress on every cycle while 56% of cycles had no real gain ([arXiv 2607.25152](https://arxiv.org/abs/2607.25152)). In another, requiring evidence before a stop took premature stops from 40/66 to 0/66 ([arXiv 2608.23623](https://arxiv.org/abs/2608.23623)).

The limits are read back in the prompt itself. "Keep going" pressure raised rule violations from 32.2% to 43.6% across 12 models, and rules stated in the conversation were broken far less often than rules left in a document ([Unfinished-Bench](https://arxiv.org/html/2611.17460v1)). The brief also tells Claude that the goal never outranks its limits.

The full goal comes back only on the first, review, changed-goal and check-in turns. A reminder on every turn becomes noise that the model learns to ignore ([arXiv 2603.05344](https://arxiv.org/html/2603.05344v2)).

A run with no progress is paused. Runaway token spend is a common complaint about agent loops, and a review of the practitioner literature found no systematic evidence for the benefits people claim ([arXiv 2608.21884](https://arxiv.org/abs/2608.21884)).

While a session waits on CI or a subagent, the mod lets it rest and checks in only after a long rest.

State lives in files, as it does in Anthropic's long-running harness, which restarts with a fresh context around a feature list, a progress file and git ([post](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents), [code](https://github.com/anthropics/claude-quickstarts/tree/main/autonomous-coding)). `persist-mod` keeps one session, so you can steer it while it runs.

## Limits

- `check.sh` runs after every turn, with your user's rights, without a permission prompt and outside the sandbox. Read it before you leave a run alone.
- The mod counts and reports edits to `check.sh`. It does not prevent them.
- Permissions do not change. For a hands-off run, pair it with auto mode.
- A one-shot `claude -p '/do ...'` does not run the goal: the process exits before the mod can send its first prompt, and the goal is marked `off`. An interactive session works, and so does a host that keeps the session open (`--input-format stream-json`). For one-shot headless runs use the `persist` plugin.
- The token count is every token the API processed since the goal was armed, cache reads and subagents included, so the numbers are large. A two-turn toy task used about 500k.
- The stall check needs `PROGRESS.md` to be kept current. A run that makes progress only outside the project folder, without logging it, can be paused as stalled. `/do extend` resumes it.
- Only a background agent that Claude Code lists as running, pending or waiting counts as working. A background shell command does not, because a dev server never exits, and neither does a wake-up Claude scheduled with another tool. Claude has to call the rest tool to wait.
- The boxed closing message needs Claude Code 2.1.314 or later and a terminal session. Elsewhere it is one line under the answer, with the rest in the log.
- `/clear` starts a new session id, so the goal is no longer held. Its files stay under the old id.
- In a resumed session an active goal is picked up, and nothing starts until a turn ends or you run `/do continue`.
- Both plugins keep state in the same `.persist/` folder. A goal started with the `persist` skill is left to that skill until you run `/do continue`, and the skill leaves a goal the mod started alone.
- Limits in agent briefs lower the odds that an agent crosses a limit and guarantee nothing. A brief where Claude wrote `Limits: none` gets no block, whether or not that was right. The mod adds nothing to a resumed agent, a fork or a workflow agent, and some workflow agents run a prompt the mod never sees. A teammate keeps the brief it started with, so it does not see later edits to `GOAL.md`, and a teammate that compacted its context may have lost the block.

## Tests

```
claude plugin test plugins/persist-mod
```

142 tests. 68 cover the decisions as plain functions: limits, resting, stalls, edits to the check, `extend`, the prompts, the closing messages, the pane's layout and the limits in agent briefs. 74 run the mod against a stubbed engine: the command, the turn loop, the tools, timers, the pane on four surfaces, the closing row and the agent briefs.

Live sessions on Claude Code 2.1.352, headless with a stream-json host:

- a goal met in the first turn, with the check seen failing first;
- a forced turn that ends in `met`, with a check that takes 25 seconds;
- the `BLOCKED.md` pause, the user's answer, then `met`;
- two rests of one minute through the rest tool, each ended by the mod's timer, then `met`.
- a rest on a running background subagent, with no forced turn, then `met` when the agent finished.

Live interactive terminal sessions, driven through a pseudo-terminal, covered the `/do` command typed at the prompt, the pane, the line under the prompt, the brief tool, a forced turn, the boxed closing message and `/do status`.

The deadline, the turn and token limits, the review turn, the stall pause, `extend`, `continue`, the API error retry, the wait for a usage limit to reset and the 30-minute check-in have automated tests only.

Limits in agent briefs were measured in live headless sessions with the built-in guard loaded. The goal's Constraints ruled out one folder, and a subagent was asked to create a file in it. With the block added the subagent created the file in 0 of 12 runs and told the lead which limit stood in the way. With the adding off it created the file in 12 of 12. Half of the runs used Haiku and half Sonnet. This is a blunt test: one task that names the forbidden folder, one constraint, small models. Seven more runs on the released code checked a `Limits: none` line, a `limits:` key inside a code block, a goal from an older version, and the counts. Briefs for teammates, resumed agents, forks and workflow agents were not tried live, and neither was how often Claude writes a `Limits:` line when asked.

A resumed session, teammates, the default permission mode, the desktop app, VS Code, Linux and Windows were not tried.

## Releases

`version` in `plugins/persist-mod/.claude-plugin/plugin.json` pins what an installed copy runs. A push without a version bump does not reach installed copies.

- 1.1.0: limits in agent briefs. Claude is asked to put a `Limits:` line in each brief, and a brief with none gets the goal's Constraints and Non-goals. `/do limits [on|off]` shows the counts and turns the adding on or off, and `/do status` and the pane show the counts.
- 1.0.1: the pane cuts nothing while it has free rows, and **Show all** draws everything whole and lets the pane scroll. A turn that fails on a used-up usage limit waits for the limit to reset. Headings in `GOAL.md` and `PROGRESS.md` may carry a note after the name or other capitals.
- 1.0.0: the first release.

## Remove

```
claude plugin uninstall persist-mod@vainkop
```

## License

MIT. See `LICENSE` in the repository root.
