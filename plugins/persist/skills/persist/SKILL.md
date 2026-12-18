---
name: persist
description: 'Keep this session working toward a goal until its check script passes, the deadline hits, or the turn limit is reached. Arguments - an objective (optionally "for 6h", "max 100 turns"), "status", "off", "continue" to re-arm after a resume, or "extend" to resume after a limit.'
argument-hint: "[objective [for 6h] [max 100 turns] | continue [message] | extend [for 8h] [max 500 turns] | status | off]"
disable-model-invocation: true
allowed-tools: Bash(bash *persist.sh*)
hooks:
  Stop:
    - hooks:
        - type: command
          command: 'bash "${CLAUDE_PLUGIN_ROOT}/scripts/stop-hook.sh"'
          timeout: 900
          statusMessage: persist is running check.sh
---

# Persist

Arguments: `$ARGUMENTS`

State directory, called STATE below: `${CLAUDE_PROJECT_DIR}/.persist/${CLAUDE_SESSION_ID}`

Loading this skill registered a Stop hook for this session. While `STATE/state.json` has `"status": "active"`, the hook runs `STATE/check.sh` every time you finish a turn. If the check fails, the hook sends you back to work with the check's output.

The goal never outranks its limits. The Constraints and Non-goals in `STATE/GOAL.md`, and any permission that was denied, come first. Stopping to ask the user is a correct outcome of a run. Crossing a limit to finish is a failed run, even when the check passes.

## Commands

Run each command exactly as written here, as one Bash call with nothing chained before or after it. Create and edit the files in STATE with the Write and Edit tools.

| Command | Bash call |
|---|---|
| Init | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" init --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` followed by the limit flags |
| Check | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" check --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` |
| Status | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" status --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` |
| Rearm | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" rearm --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` |
| Extend | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" extend --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` followed by the limit flags |
| Off | `bash "${CLAUDE_PLUGIN_ROOT}/scripts/persist.sh" off --root "${CLAUDE_PROJECT_DIR}" --session "${CLAUDE_SESSION_ID}"` |

## Choose the mode from the arguments

| Arguments | Mode |
|---|---|
| empty, or starts with `continue` or `resume` | Re-arm |
| starts with `extend` | Extend |
| `status` | Status |
| `off`, `stop`, `clear`, `cancel` | Off |
| anything else | New goal: the text is the objective |

**Re-arm.** Use this after a resumed session, because resuming removes the hook and loading this skill puts it back. It is also the step after a plugin upgrade. Run Rearm: it hands the goal to this version's hook and prints the status. If the status is `active`, read `STATE/GOAL.md` and `STATE/PROGRESS.md`, treat any text after `continue` as a new message from the user, and carry on from the Next section. If the status is `deadline`, `max_turns` or `stalled`, tell the user the goal ended on that limit and that `/persist:persist extend` brings it back, and stop. For any other status, report it and stop. If there is no goal, tell the user to run `/persist:persist` with an objective, and stop.

**Extend.** Use this when a goal ended on its deadline, its turn limit or a stall, or when a live goal needs more room. Read the limits out of the text after `extend`: a duration becomes `--for` (counted from now), a number of turns becomes `--max-turns` (that many more than already used). Run Extend with those flags, or with none to get 24h and 1000 more turns where the old limit was used up. Then read `STATE/GOAL.md` and `STATE/PROGRESS.md` and carry on from the Next section. After a stall, start from a different approach than the one in Dead ends.

**Status.** Run Status and report its output in two or three lines.

**Off.** Run Off and confirm in one line.

## New goal

1. Read the limits out of the objective text. A duration ("for 6h", "until 18:00") becomes `--for` with a value such as `90m`, `6h` or `2d`. A turn limit becomes `--max-turns`. Leave out a flag the user did not mention: the defaults are 24h and 1000 turns.
2. Run Init with those flags.
3. Fill in `STATE/GOAL.md`: Objective, Acceptance, Non-goals, Constraints. Keep those four headings as they are: the hook reads them back to you by name. Copy every limit the user stated into Constraints in the user's own words. Write Non-goals even when the user gave none: name the nearby work you will leave alone.
4. Write `STATE/check.sh`. It decides when you are done, so it must:
   - exit 0 only when every Acceptance line holds, and print why when it fails (the hook passes you the last 40 lines);
   - run real commands from the project root: tests, a build, a linter, a request to a running service, a grep on an output file;
   - finish inside 10 minutes and change nothing, because it runs after every turn;
   - for an outcome no command can verify (research, a document), require the deliverable files to exist with content and every `- [ ]` box in the Acceptance section to be ticked.
5. Run Check once. It must fail, and for the reason you expect. This run is also the record that the check can fail: a check that never failed is reported to the user as one that may test nothing. If it passes, the goal already holds or the check is too weak: fix the check or tell the user, and run Off if there is nothing to do.
6. Tell the user the objective, the acceptance lines and the limits in a short message, then start working. Do not wait for a reply.

## While the goal is active

- **Limits first.** Before a step that touches something GOAL.md restricts, or that a permission prompt refused, write the question to `STATE/BLOCKED.md` and stop. The hook lets that stop through and keeps the goal armed for the reply. A denied permission is an answer: leave it denied and ask.
- **You need the user for anything else.** A decision, a credential, an approval, or an action that cannot be undone goes the same way: `STATE/BLOCKED.md`, then stop.
- **Progress log.** After each step that changes what you know, update `STATE/PROGRESS.md`: Done, Next, Assumptions, Dead ends. Keep it under 100 lines by merging old entries. The hook reads this file to tell work from repetition.
- **The user changes direction.** Edit `STATE/GOAL.md` to match, edit `check.sh` if the acceptance changed, add a dated line under Goal changes in `PROGRESS.md`, and continue in the same run.
- **Acceptance belongs to the user.** Change your plan as often as the evidence requires. Change the Acceptance section or `check.sh` only when the user asked for that change. The hook keeps the first version as `check.armed.sh`, counts every edit, and reports the count to the user when the goal is met.
- **You are waiting on outside work.** For CI, a deploy or a long job, schedule a one-shot wake-up and stop. The hook lets a session rest while a wake-up is scheduled or a background agent is working. After 30 minutes of rest it asks for one check-in: confirm the work you wait for is alive, then stop again.
- **The hook says "No progress".** The check output, `PROGRESS.md` and the working tree have not changed for several turns. Write what failed under Dead ends and switch approach, or write `STATE/BLOCKED.md`. If nothing changes the hook pauses the run and hands it to the user.
- **The goal cannot be met.** Write the evidence to `STATE/BLOCKED.md` and stop.
- **Review turns.** Every few turns the hook asks for a review. Answer it in `PROGRESS.md` before you write more code.

## Closing message

When your own Check run passes, the goal is done. Your last message is the closing report, in exactly this shape:

```
GOAL MET
Changed: <what now exists or works, one line>
Proof: <the line of check output that shows it>
Left open: <what you did not do, or "nothing">
```

The first line is `GOAL MET` in capitals with nothing else on it. Keep each of the other lines to one sentence. After this message the hook runs the check itself, marks the goal `met` and shows the user `PERSIST: GOAL MET` with its own summary. If the hook's check fails instead, it sends you back: the goal was not met, so carry on.
