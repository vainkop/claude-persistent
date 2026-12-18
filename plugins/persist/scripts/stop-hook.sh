#!/bin/bash
# stop-hook.sh: Claude Code Stop hook for the persist skill.
#
# Reads the Stop event JSON on stdin. When this session has an active goal in
# <project>/.persist/<session_id>/, it runs check.sh and blocks the stop until
# the check passes or a limit is reached.
#
# Order of decisions, first match wins:
#   1. BLOCKED.md exists          -> let it stop, goal stays armed
#   2. check.sh exits 0           -> met
#   3. deadline or turn limit     -> let it stop, goal not met
#   4. work is running elsewhere  -> rest (one check-in turn per rest_max)
#   5. no progress for too long   -> stalled, let it stop
#   6. otherwise                  -> block the stop and send Claude back
#
# Every path that is not "goal active and not met" exits 0 with no decision, so
# a broken or missing state can never trap a session.
# Written for macOS /bin/bash 3.2. Needs jq.
set -u

input=$(cat)

if ! command -v jq > /dev/null 2>&1; then
  echo "persist: jq not found, Stop hook is inactive" >&2
  exit 0
fi

sid=$(printf '%s' "$input" | jq -r '.session_id // empty' 2> /dev/null)
cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2> /dev/null)
root=${CLAUDE_PROJECT_DIR:-$cwd}
[ -n "$sid" ] && [ -n "$root" ] || exit 0
case "$sid" in *[!A-Za-z0-9._-]* | .*) exit 0 ;; esac

dir="$root/.persist/$sid"
state="$dir/state.json"
[ -f "$state" ] || exit 0
[ "$(jq -r '.status // empty' "$state" 2> /dev/null)" = "active" ] || exit 0

# shellcheck source=lib.sh
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

# A number from state.json, or the default. A state file can lack a field
# (another version wrote it, or someone edited it), so every read has a default.
num() { # field default
  local v
  v=$(jq -r ".$1 // empty" "$state" 2> /dev/null)
  case "$v" in '' | *[!0-9]*) echo "$2" ;; *) echo "$v" ;; esac
}

# A newer version of this plugin took the goal over in this session (see
# take_over in persist.sh). Its hook is registered next to this one; stand down.
[ "$(num owner_version 0)" -gt "$(persist_version_num "$PERSIST_VERSION")" ] && exit 0

now=$(date +%s)
deadline=$(num deadline 0)
max_turns=$(num max_turns 1000)
turns=$(num turns 0)
review_every=$(num review_every 5)
[ "$review_every" -gt 0 ] || review_every=5
check_timeout=$(num check_timeout 600)
# This hook is cancelled at 900s, and a cancelled hook lets the session stop.
[ "$check_timeout" -gt 840 ] && check_timeout=840
rest_max=$(num rest_max 1800)
rest_since=$(num rest_since 0)
stall_warn=$(num stall_warn 5)
[ "$stall_warn" -gt 0 ] || stall_warn=5
stall_stop=$(num stall_stop 15)
stall_count=$(num stall_count 0)

save() { # jq filter, plus any --arg pairs
  local filter=$1
  shift
  jq "$@" "$filter" "$state" > "$state.tmp.$$" 2> /dev/null && mv "$state.tmp.$$" "$state"
}

# One line per stop in hook.log, so a long unattended run can be read back
# later: when, what the hook decided, and every background task it saw.
all_tasks=$(printf '%s' "$input" | jq -r '
  [ (.background_tasks // [])[] | "\(.type // "task"):\((.status // "?") | ascii_downcase)" ]
  + ((.session_crons // []) | length | if . > 0 then ["wake-up x\(.)"] else [] end)
  | join(",")' 2> /dev/null)
log_event() { # decision
  local log="$dir/hook.log"
  printf '%s %s turn=%s rc=%s tasks=[%s]\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" \
    "$turns" "${check_rc:--}" "$all_tasks" >> "$log" 2> /dev/null
  if [ "$(wc -l < "$log" 2> /dev/null | tr -d ' ')" -gt 2000 ] 2> /dev/null; then
    tail -n 1500 "$log" > "$log.tmp" 2> /dev/null && mv "$log.tmp" "$log"
  fi
}

allow() { # decision, message for the user; the stop goes through
  log_event "$1"
  jq -n --arg m "$2" '{systemMessage: $m}'
  exit 0
}

# Body of one "## Heading" section of a file in the state folder, blank lines
# dropped.
section() { # file heading
  awk -v h="## $2" '
    $0 == h { on = 1; next }
    /^## / { on = 0 }
    on && NF { print }' "$dir/$1" 2> /dev/null
}

# 1. Claude asked for the user. Let it stop once; the goal stays armed.
if [ -f "$dir/BLOCKED.md" ]; then
  mv "$dir/BLOCKED.md" "$dir/BLOCKED.last.md"
  save '.last_event = "paused: waiting for the user"'
  question=$(head -n 8 "$dir/BLOCKED.last.md" 2> /dev/null | head -c 600)
  allow paused "PERSIST: PAUSED - CLAUDE NEEDS YOU
$question
The goal stays armed: answer in this session and the run goes on.
Question file: $dir/BLOCKED.last.md"
fi

# 2. Run the acceptance check from the project root, with a time limit.
persist_track_check "$dir" "$state"
check_changed=$CHECK_CHANGED
persist_run_check "$root" "$dir" "$check_timeout"
check_rc=$CHECK_RC
[ "$check_rc" -ne 0 ] && save '.fail_seen = true'
check_edits=$(num check_edits 0)

if [ "$check_rc" -eq 0 ]; then
  # The closing message: a headline nobody can miss, then a short summary
  # built from the goal and progress files.
  started=$(num started "$now")
  msg="PERSIST: GOAL MET"
  objective=$(section GOAL.md Objective | tr '\n' ' ' | head -c 240)
  [ -n "$objective" ] && msg="$msg
Objective: $objective"
  msg="$msg
Result: check.sh passed. $turns forced turn(s), $(persist_fmt_left $((now - started))) elapsed."
  done_lines=$(section PROGRESS.md Done | head -n 6 | head -c 500)
  [ -n "$done_lines" ] && msg="$msg
Done:
$done_lines"
  # A gate that was never seen closed proves nothing.
  if [ "$(jq -r '.fail_seen // false' "$state" 2> /dev/null)" != "true" ]; then
    msg="$msg
WARNING: check.sh never failed during this run, so it may not test anything."
  fi
  if [ "$check_edits" -gt 0 ]; then
    msg="$msg
WARNING: check.sh was edited $check_edits time(s) during the run. The armed version is $dir/check.armed.sh: compare the two before you trust this result."
  fi
  msg="$msg
State: $dir"
  save '.status = "met" | .last_check_rc = 0 | .rest_since = 0 | .last_event = "goal met: check.sh passed"'
  allow met "$msg"
fi

# 3. Hard limits. The goal is not met, but the session may stop.
if [ "$now" -ge "$deadline" ]; then
  save '.status = "deadline" | .last_check_rc = ($rc | tonumber) | .last_event = "deadline reached, goal not met"' --arg rc "$check_rc"
  allow deadline "PERSIST: GOAL NOT MET - DEADLINE REACHED
check.sh exit $check_rc after $turns forced turn(s). To go on: /persist:persist extend
State: $dir"
fi
if [ "$turns" -ge "$max_turns" ]; then
  save '.status = "max_turns" | .last_check_rc = ($rc | tonumber) | .last_event = "turn limit reached, goal not met"' --arg rc "$check_rc"
  allow max_turns "PERSIST: GOAL NOT MET - TURN LIMIT REACHED
check.sh exit $check_rc after $max_turns forced turns. To go on: /persist:persist extend
State: $dir"
fi

# 4. Resting. Something that is still working will wake this session, so let
#    it idle instead of burning tokens.
#    - A background shell or monitor alone does not count: a dev server never
#      exits, and the session would never wake.
#    - A task that is idle or finished does not count either: an idle teammate
#      stays listed and would hold the session in rest for good.
rest_on=$(printf '%s' "$input" | jq -c '
  def state: (.status // "running") | ascii_downcase;
  def working: state as $s
    | (["idle", "completed", "complete", "done", "finished", "failed", "error",
        "stopped", "killed", "cancelled", "canceled", "exited"] | index($s)) == null;
  [ (.background_tasks // [])[]
    | select(.type != "shell" and .type != "monitor")
    | select(working)
    | "\(.type // "task"):\(state)" ]
  + ((.session_crons // []) | length | if . > 0 then ["wake-up x\(.)"] else [] end)' 2> /dev/null)
[ -n "$rest_on" ] || rest_on='[]'
rest_count=$(printf '%s' "$rest_on" | jq 'length' 2> /dev/null)
case "$rest_count" in '' | *[!0-9]*) rest_count=0 ;; esac

checkin=0
rested=0
if [ "$rest_count" -gt 0 ]; then
  [ "$rest_since" -gt 0 ] || rest_since=$now
  rested=$((now - rest_since))
  if [ "$rested" -lt "$rest_max" ]; then
    save '.rest_on = $on | .rest_since = ($rs | tonumber) | .last_check_rc = ($rc | tonumber)
          | .last_event = "resting until a wake-up or background task"' \
      --argjson on "$rest_on" --arg rs "$rest_since" --arg rc "$check_rc"
    log_event rest
    exit 0
  fi
  # Rested a full rest_max with nothing changing the picture. Spend one turn
  # to confirm the work it waits for is alive, then start a new rest window.
  checkin=1
  rest_since=$now
else
  rest_since=0
  rest_on='[]'
fi

# 5. Stall. The same failure, the same notes and the same tree, turn after
#    turn, means more turns will not help. Warn first, then hand it back.
#    Check-in turns are waiting, not stalling, so they are left out.
goal_sha=$(persist_sha_file "$dir/GOAL.md")
stall_hash=$(jq -r '.stall_hash // empty' "$state" 2> /dev/null)
if [ "$checkin" -eq 0 ]; then
  tree=""
  if git -C "$root" rev-parse --git-dir > /dev/null 2>&1; then
    tree="$(git -C "$root" rev-parse HEAD 2> /dev/null) $(git -C "$root" status --porcelain 2> /dev/null | persist_sha_stdin)"
  fi
  fingerprint=$(printf '%s\n%s\n%s\n%s\n%s' "$check_rc" "$CHECK_OUT" \
    "$(persist_sha_file "$dir/PROGRESS.md")" "$goal_sha" "$tree" | persist_sha_stdin)
  if [ "$fingerprint" = "$stall_hash" ]; then
    stall_count=$((stall_count + 1))
  else
    stall_count=1
    stall_hash=$fingerprint
  fi
  if [ "$stall_count" -ge "$stall_stop" ]; then
    save '.status = "stalled" | .stall_count = ($sc | tonumber) | .last_check_rc = ($rc | tonumber)
          | .last_event = "stalled: no progress, goal not met"' --arg sc "$stall_count" --arg rc "$check_rc"
    allow stalled "PERSIST: GOAL NOT MET - STALLED
$stall_count forced turns in a row with the same check output and no change in PROGRESS.md or the working tree. To go on: /persist:persist extend
State: $dir"
  fi
fi

# 6. Not met: send Claude back to work.
turns=$((turns + 1))
goal_prev=$(jq -r '.goal_sha // empty' "$state" 2> /dev/null)
goal_changed=0
[ -n "$goal_prev" ] && [ "$goal_prev" != "$goal_sha" ] && goal_changed=1
review=0
[ $((turns % review_every)) -eq 0 ] && review=1

save '.turns = ($t | tonumber) | .last_check_rc = ($rc | tonumber) | .goal_sha = $g
      | .stall_hash = $sh | .stall_count = ($sc | tonumber)
      | .rest_since = ($rs | tonumber) | .rest_on = $on | .last_event = $ev' \
  --arg t "$turns" --arg rc "$check_rc" --arg g "$goal_sha" --arg sh "$stall_hash" \
  --arg sc "$stall_count" --arg rs "$rest_since" --argjson on "$rest_on" \
  --arg ev "$([ "$checkin" -eq 1 ] && echo 'check-in turn after a long rest' || echo 'blocked stop: check failed')"

tail_out=$(printf '%s\n' "$CHECK_OUT" | tail -n 40 | tail -c 2500)
[ -n "$tail_out" ] || tail_out="(no output)"
if [ "$CHECK_TIMED_OUT" -eq 1 ]; then
  verdict="check.sh timed out after ${check_timeout}s"
else
  verdict="check.sh exit $check_rc"
fi

if [ "$checkin" -eq 1 ]; then
  lead="persist: check-in. This session has rested $((rested / 60)) min on: $(printf '%s' "$rest_on" | jq -r 'join(", ")'). Goal not met."
else
  lead="persist: goal not met."
fi

reason="$lead Turn $turns of $max_turns, $(persist_fmt_left $((deadline - now))) left. $verdict:
$tail_out
"

# The goal and its limits go back to the end of the context on the first
# forced turn, on review turns, after a change and on check-ins. Saying them on
# every turn would turn them into noise; never saying them lets them fade.
if [ -z "$goal_prev" ] || [ "$review" -eq 1 ] || [ "$goal_changed" -eq 1 ] || [ "$checkin" -eq 1 ]; then
  objective=$(section GOAL.md Objective | head -c 300)
  constraints=$(section GOAL.md Constraints | head -c 600)
  nongoals=$(section GOAL.md Non-goals | head -c 400)
  [ -n "$objective" ] && reason="$reason
Objective: $objective"
  [ -n "$constraints" ] && reason="$reason
Constraints:
$constraints"
  [ -n "$nongoals" ] && reason="$reason
Out of scope:
$nongoals"
fi

[ "$goal_changed" -eq 1 ] && reason="$reason
GOAL.md changed since your last stop: re-read $dir/GOAL.md."

[ "$check_changed" -eq 1 ] && reason="$reason
check.sh changed since your last stop. Only the user decides what counts as done: note who asked for the change under Goal changes in PROGRESS.md, or restore $dir/check.armed.sh."

reason="$reason
The limits in GOAL.md and any denied permission outrank the goal. If the next step would cross one, write the question to $dir/BLOCKED.md and stop."

if [ "$checkin" -eq 1 ]; then
  reason="$reason
Check that each thing you are waiting for is still doing work that moves the goal. If one is idle or finished, take the next step yourself or give it new work. If you are still waiting, note what for in PROGRESS.md and stop again."
else
  reason="$reason
Log what you tried in PROGRESS.md, then take the next step."
fi

if [ "$checkin" -eq 0 ] && [ "$stall_count" -ge "$stall_warn" ] && [ $(((stall_count - stall_warn) % stall_warn)) -eq 0 ]; then
  reason="$reason
No progress: $stall_count turns with the same check output and no change in PROGRESS.md or the working tree. Stop repeating the approach. Write what failed under Dead ends and try a different one, or write BLOCKED.md if you are out of options. persist pauses the run at $stall_stop."
fi

if [ "$review" -eq 1 ]; then
  reason="$reason
Review turn: before more work, list each assumption your current approach relies on, test the weakest one, and change approach if it fails.
Rules, in case they left your context: change check.sh or the Acceptance section only on the user's word. When you need the user (decision, credentials, approval, a denied permission), write the question to $dir/BLOCKED.md and stop. When you wait on outside work, schedule a one-shot wake-up and stop."
fi

has_shell=$(printf '%s' "$input" | jq -r '[(.background_tasks // [])[] | select(.type == "shell" or .type == "monitor")] | length' 2> /dev/null)
case "$has_shell" in
  '' | 0) ;;
  *) reason="$reason
A background command is still running. To wait for it, schedule a one-shot wake-up and stop: persist rests while a wake-up is scheduled." ;;
esac

log_event "$([ "$checkin" -eq 1 ] && echo check-in || echo block)"
jq -n --arg r "$reason" '{decision: "block", reason: $r}'
exit 0
