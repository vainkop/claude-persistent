#!/bin/bash
# Tests for the persist plugin scripts. Run: bash tests/run.sh
# Works on macOS /bin/bash 3.2. Needs jq.
set -u

here=$(cd "$(dirname "$0")" && pwd)
plugin="$here/../plugins/persist"
STOP="$plugin/scripts/stop-hook.sh"
PERSIST="$plugin/scripts/persist.sh"

pass=0
fail=0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
n=0

ok()  { pass=$((pass + 1)); printf 'ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf 'FAIL %s\n       %s\n' "$1" "$2"; }

assert_eq() { # name expected actual
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$2] got [$3]"; fi
}
assert_contains() { # name haystack needle
  case "$2" in
    *"$3"*) ok "$1" ;;
    *) bad "$1" "missing [$3] in [$(printf '%s' "$2" | head -c 400)]" ;;
  esac
}
assert_not_contains() { # name haystack needle
  case "$2" in
    *"$3"*) bad "$1" "unexpected [$3]" ;;
    *) ok "$1" ;;
  esac
}

# Sets $p to a fresh project directory. Not a $(...) call: a subshell would lose the counter.
new_project() { n=$((n + 1)); p="$tmp/p$n"; mkdir -p "$p"; }
sdir() { printf '%s/.persist/%s' "$1" "$2"; }
state() { jq -r ".$3" "$(sdir "$1" "$2")/state.json"; }
set_state() { # root sid jq-filter
  local f; f="$(sdir "$1" "$2")/state.json"
  jq "$3" "$f" > "$f.tmp" && mv "$f.tmp" "$f"
}
arm() { # root sid [init args...]
  local root=$1 sid=$2; shift 2
  bash "$PERSIST" init --root "$root" --session "$sid" "$@" > /dev/null
}
set_check() { printf '%s\n' "$3" > "$(sdir "$1" "$2")/check.sh"; }

# run_stop root sid [extra-json-object]; sets OUT and RC
run_stop() {
  local extra=${3:-'{}'}
  OUT=$(jq -n --arg s "$2" --arg c "$1" --argjson x "$extra" \
    '{session_id:$s, cwd:$c, hook_event_name:"Stop", stop_hook_active:false,
      last_assistant_message:"done", background_tasks:[], session_crons:[]} + $x' |
    CLAUDE_PROJECT_DIR="$1" bash "$STOP" 2> "$tmp/stderr")
  RC=$?
}
decision() { printf '%s' "$OUT" | jq -r '.decision // empty' 2> /dev/null; }
reason() { printf '%s' "$OUT" | jq -r '.reason // empty' 2> /dev/null; }

# ---------------------------------------------------------------- persist.sh

new_project
out=$(bash "$PERSIST" init --root "$p" --session s1 --for 2h --max-turns 50 2>&1)
rc=$?
assert_eq "init exits 0" 0 "$rc"
assert_eq "init sets status active" active "$(state "$p" s1 status)"
assert_eq "init sets max_turns" 50 "$(state "$p" s1 max_turns)"
assert_eq "init starts at turn 0" 0 "$(state "$p" s1 turns)"
span=$(( $(state "$p" s1 deadline) - $(state "$p" s1 started) ))
assert_eq "init --for 2h gives 7200s deadline" 7200 "$span"
for f in GOAL.md PROGRESS.md check.sh state.json; do
  if [ -f "$(sdir "$p" s1)/$f" ]; then ok "init creates $f"; else bad "init creates $f" "missing"; fi
done
assert_contains "init prints the state directory" "$out" "$(sdir "$p" s1)"

new_project
arm "$p" s1
span=$(( $(state "$p" s1 deadline) - $(state "$p" s1 started) ))
assert_eq "init default deadline is 24h" 86400 "$span"
assert_eq "init default max_turns is 1000" 1000 "$(state "$p" s1 max_turns)"

new_project
arm "$p" s1 --for 90m
span=$(( $(state "$p" s1 deadline) - $(state "$p" s1 started) ))
assert_eq "init --for 90m gives 5400s deadline" 5400 "$span"

new_project
bash "$PERSIST" init --root "$p" --session s1 --for banana > /dev/null 2>&1
assert_eq "init rejects a bad duration" 2 "$?"
if [ -e "$(sdir "$p" s1)/state.json" ]; then bad "bad duration writes no state" "state.json exists"; else ok "bad duration writes no state"; fi

new_project
bash "$PERSIST" init --root "$p" --session s1 --check-timeout 900 > /dev/null 2>&1
assert_eq "init rejects a check timeout above the hook limit" 2 "$?"
bash "$PERSIST" init --root "$p" --session "../evil" > /dev/null 2>&1
assert_eq "init rejects a session id with a path in it" 2 "$?"

new_project
arm "$p" s1
echo "old goal text" > "$(sdir "$p" s1)/GOAL.md"
set_state "$p" s1 '.turns = 7'
arm "$p" s1
assert_eq "second init resets turns" 0 "$(state "$p" s1 turns)"
if grep -rq "old goal text" "$(sdir "$p" s1)/history" 2> /dev/null; then ok "second init archives the old goal"; else bad "second init archives the old goal" "not found under history/"; fi
assert_not_contains "second init starts a fresh GOAL.md" "$(cat "$(sdir "$p" s1)/GOAL.md")" "old goal text"

new_project
git -C "$p" init -q
arm "$p" s1
arm "$p" s1
cnt=$(grep -c '^\.persist/$' "$p/.git/info/exclude" 2> /dev/null)
assert_eq "init adds .persist/ to .git/info/exclude once" 1 "$cnt"

new_project
arm "$p" s1
out=$(bash "$PERSIST" status --root "$p" --session s1 2>&1)
assert_contains "status shows active" "$out" "active"
bash "$PERSIST" off --root "$p" --session s1 > /dev/null 2>&1
assert_eq "off sets status off" off "$(state "$p" s1 status)"
out=$(bash "$PERSIST" status --root "$p" --session nope 2>&1)
assert_contains "status without a goal says so" "$out" "no goal"

# -------------------------------------------------------------- stop-hook.sh

new_project
run_stop "$p" s1
assert_eq "no state: exit 0" 0 "$RC"
assert_eq "no state: no output" "" "$OUT"

new_project
arm "$p" s1
set_check "$p" s1 'echo "2 tests failed: test_login"; exit 1'
run_stop "$p" s1
assert_eq "failing check: exit 0" 0 "$RC"
assert_eq "failing check: blocks" block "$(decision)"
assert_contains "failing check: reason carries check output" "$(reason)" "2 tests failed: test_login"
assert_contains "failing check: reason points at GOAL.md" "$(reason)" "GOAL.md"
assert_eq "failing check: turn counted" 1 "$(state "$p" s1 turns)"
assert_eq "failing check: stays active" active "$(state "$p" s1 status)"

run_stop "$p" other-session
assert_eq "other session: no output" "" "$OUT"
assert_eq "other session: turn not counted" 1 "$(state "$p" s1 turns)"

new_project
arm "$p" s1
set_check "$p" s1 'test -f out.txt'
run_stop "$p" s1
assert_eq "check runs in the project root: blocks without the file" block "$(decision)"
touch "$p/out.txt"
run_stop "$p" s1
assert_eq "passing check: does not block" "" "$(decision)"
assert_eq "passing check: status met" met "$(state "$p" s1 status)"
assert_contains "passing check: tells the user" "$OUT" "systemMessage"
rm "$p/out.txt"
run_stop "$p" s1
assert_eq "after met: hook is inert" "" "$OUT"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
set_state "$p" s1 '.deadline = 1000'
run_stop "$p" s1
assert_eq "deadline passed: does not block" "" "$(decision)"
assert_eq "deadline passed: status deadline" deadline "$(state "$p" s1 status)"

new_project
arm "$p" s1
touch "$p/done"
set_check "$p" s1 'test -f done'
set_state "$p" s1 '.deadline = 1000'
run_stop "$p" s1
assert_eq "deadline passed but check passes: status met" met "$(state "$p" s1 status)"

new_project
arm "$p" s1 --max-turns 3
set_check "$p" s1 'exit 1'
run_stop "$p" s1; run_stop "$p" s1; run_stop "$p" s1
assert_eq "turn 3 of 3 still blocks" block "$(decision)"
run_stop "$p" s1
assert_eq "turn limit reached: does not block" "" "$(decision)"
assert_eq "turn limit reached: status max_turns" max_turns "$(state "$p" s1 status)"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
echo "Need the prod DB password" > "$(sdir "$p" s1)/BLOCKED.md"
run_stop "$p" s1
assert_eq "BLOCKED.md: does not block" "" "$(decision)"
assert_eq "BLOCKED.md: stays active" active "$(state "$p" s1 status)"
assert_eq "BLOCKED.md: turn not counted" 0 "$(state "$p" s1 turns)"
if [ -e "$(sdir "$p" s1)/BLOCKED.md" ]; then bad "BLOCKED.md is consumed" "still there"; else ok "BLOCKED.md is consumed"; fi
if grep -q "prod DB password" "$(sdir "$p" s1)/BLOCKED.last.md" 2> /dev/null; then ok "BLOCKED.md kept as BLOCKED.last.md"; else bad "BLOCKED.md kept as BLOCKED.last.md" "missing"; fi
run_stop "$p" s1
assert_eq "after the user answers: blocks again" block "$(decision)"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
run_stop "$p" s1 '{"session_crons":[{"id":"c1","schedule":"5 14 17 12 *","recurring":false,"prompt":"check CI"}]}'
assert_eq "scheduled wake-up: rests, no block" "" "$(decision)"
assert_eq "scheduled wake-up: stays active" active "$(state "$p" s1 status)"
assert_eq "scheduled wake-up: turn not counted" 0 "$(state "$p" s1 turns)"

run_stop "$p" s1 '{"background_tasks":[{"id":"t1","type":"subagent","status":"running","description":"research"}]}'
assert_eq "running subagent: rests, no block" "" "$(decision)"

run_stop "$p" s1 '{"background_tasks":[{"id":"t2","type":"shell","status":"running","description":"dev server","command":"npm run dev"}]}'
assert_eq "background shell only: blocks" block "$(decision)"
assert_contains "background shell only: says how to wait" "$(reason)" "wake-up"

new_project
arm "$p" s1
touch "$p/done"
set_check "$p" s1 'test -f done'
run_stop "$p" s1 '{"session_crons":[{"id":"c1","schedule":"* * * * *","recurring":true,"prompt":"x"}]}'
assert_eq "wake-up scheduled but check passes: status met" met "$(state "$p" s1 status)"

new_project
arm "$p" s1 --review-every 2
set_check "$p" s1 'exit 1'
run_stop "$p" s1
assert_not_contains "turn 1: no review prompt" "$(reason)" "assumption"
run_stop "$p" s1
assert_contains "turn 2 with --review-every 2: review prompt" "$(reason)" "assumption"
assert_contains "review turn repeats the BLOCKED.md rule" "$(reason)" "$(sdir "$p" s1)/BLOCKED.md"

new_project
arm "$p" s1
bash "$PERSIST" off --root "$p" --session s1 > /dev/null
set_check "$p" s1 'exit 1'
run_stop "$p" s1
assert_eq "status off: hook is inert" "" "$OUT"

new_project
arm "$p" s1
set_check "$p" s1 'sleep 20'
set_state "$p" s1 '.check_timeout = 1'
start=$(date +%s)
run_stop "$p" s1
took=$(( $(date +%s) - start ))
assert_eq "check timeout: blocks" block "$(decision)"
assert_contains "check timeout: reason says timed out" "$(reason)" "timed out"
if [ "$took" -lt 10 ]; then ok "check timeout: returns early"; else bad "check timeout: returns early" "took ${took}s"; fi

new_project
arm "$p" s1
set_check "$p" s1 'i=0; while [ $i -lt 400 ]; do echo "noise line $i"; i=$((i+1)); done; echo "FINAL ERROR LINE"; exit 1'
run_stop "$p" s1
assert_contains "long output: keeps the tail" "$(reason)" "FINAL ERROR LINE"
assert_not_contains "long output: drops the head" "$(reason)" "noise line 5
"
len=$(printf '%s' "$(reason)" | wc -c | tr -d ' ')
if [ "$len" -lt 5000 ]; then ok "long output: reason stays under 5000 chars"; else bad "long output: reason stays under 5000 chars" "$len"; fi

new_project
arm "$p" s1
rm "$(sdir "$p" s1)/check.sh"
run_stop "$p" s1
assert_eq "missing check.sh: blocks" block "$(decision)"
assert_contains "missing check.sh: reason says so" "$(reason)" "check.sh"

new_project
arm "$p" s1
set_check "$p" s1 'printf "quote \" backslash \\\\ tab\\there\n"; exit 1'
run_stop "$p" s1
if printf '%s' "$OUT" | jq -e . > /dev/null 2>&1; then ok "odd characters: output is valid JSON"; else bad "odd characters: output is valid JSON" "$OUT"; fi

# fresh template check.sh must fail, so an unwritten check never reads as done
new_project
arm "$p" s1
run_stop "$p" s1
assert_eq "template check.sh: blocks" block "$(decision)"

# ------------------------------------------------- more stop-hook behaviour

set_goal() { # root sid objective constraint
  cat > "$(sdir "$1" "$2")/GOAL.md" << EOF
# Goal

## Objective
$3

## Acceptance
- tests pass

## Non-goals
- NONGOAL-MARK refactor the billing module

## Constraints
- $4
EOF
}

# --- what the forced turn says

new_project
arm "$p" s1
set_check "$p" s1 'echo nope; exit 1'
set_goal "$p" s1 "OBJ-MARK ship the importer" "LIMIT-MARK never touch prod"
run_stop "$p" s1
r=$(reason)
assert_contains "first forced turn recites the objective" "$r" "OBJ-MARK ship the importer"
assert_contains "first forced turn recites the constraints" "$r" "LIMIT-MARK never touch prod"
assert_contains "first forced turn recites the non-goals" "$r" "NONGOAL-MARK"
assert_contains "first forced turn says limits outrank the goal" "$r" "outrank the goal"
assert_not_contains "first forced turn: goal is not reported as changed" "$r" "GOAL.md changed"
run_stop "$p" s1
r=$(reason)
assert_not_contains "second forced turn is the short form" "$r" "OBJ-MARK"
assert_contains "short form says limits outrank the goal" "$r" "outrank the goal"
assert_contains "short form names BLOCKED.md" "$r" "$(sdir "$p" s1)/BLOCKED.md"
assert_not_contains "unchanged goal: no re-read line" "$r" "GOAL.md changed"
set_goal "$p" s1 "OBJ2-MARK ship the exporter" "LIMIT-MARK never touch prod"
run_stop "$p" s1
r=$(reason)
assert_contains "changed goal: says so" "$r" "GOAL.md changed"
assert_contains "changed goal: recites the new objective" "$r" "OBJ2-MARK ship the exporter"

# --- edits to check.sh are tracked

new_project
arm "$p" s1
set_check "$p" s1 'echo strict; exit 1'
run_stop "$p" s1
if grep -q strict "$(sdir "$p" s1)/check.armed.sh" 2> /dev/null; then ok "first evaluation keeps check.armed.sh"; else bad "first evaluation keeps check.armed.sh" "missing"; fi
assert_eq "unchanged check: no edits counted" 0 "$(state "$p" s1 check_edits)"
assert_not_contains "unchanged check: no warning" "$(reason)" "check.sh changed"
set_check "$p" s1 'echo weaker; exit 1'
run_stop "$p" s1
assert_eq "edited check: counted" 1 "$(state "$p" s1 check_edits)"
assert_contains "edited check: the forced turn flags it" "$(reason)" "check.sh changed"
if grep -q strict "$(sdir "$p" s1)/check.armed.sh" 2> /dev/null; then ok "check.armed.sh keeps the armed version"; else bad "check.armed.sh keeps the armed version" "overwritten"; fi
set_check "$p" s1 'exit 0'
run_stop "$p" s1
assert_eq "edited check then pass: status met" met "$(state "$p" s1 status)"
assert_contains "edited check then pass: the user is told" "$OUT" "edited 2 time"
assert_contains "edited check then pass: points at the armed copy" "$OUT" "check.armed.sh"

# --- a check that never failed is flagged

new_project
arm "$p" s1
set_check "$p" s1 'exit 0'
run_stop "$p" s1
assert_eq "pass on first evaluation: status met" met "$(state "$p" s1 status)"
assert_contains "pass on first evaluation: flagged as never failed" "$OUT" "never failed"

new_project
arm "$p" s1
set_check "$p" s1 'test -f done'
run_stop "$p" s1
touch "$p/done"
run_stop "$p" s1
assert_eq "fail then pass: status met" met "$(state "$p" s1 status)"
assert_not_contains "fail then pass: not flagged as never failed" "$OUT" "never failed"
assert_not_contains "fail then pass: not flagged as edited" "$OUT" "edited"

# --- persist.sh check

new_project
arm "$p" s1
set_check "$p" s1 'test -f done || { echo CHECK-OUT-MARK; exit 3; }'
out=$(bash "$PERSIST" check --root "$p" --session s1 2>&1)
rc=$?
assert_eq "check: returns the check's exit code" 3 "$rc"
assert_contains "check: prints the check output" "$out" "CHECK-OUT-MARK"
assert_eq "check: records the failure" true "$(state "$p" s1 fail_seen)"
assert_eq "check: records last_check_rc" 3 "$(state "$p" s1 last_check_rc)"
if [ -f "$(sdir "$p" s1)/check.armed.sh" ]; then ok "check: keeps check.armed.sh"; else bad "check: keeps check.armed.sh" "missing"; fi
touch "$p/done"
bash "$PERSIST" check --root "$p" --session s1 > /dev/null 2>&1
assert_eq "check: a pass returns 0" 0 "$?"
assert_eq "check: a pass does not end the goal" active "$(state "$p" s1 status)"
run_stop "$p" s1
assert_eq "check failed earlier, hook sees a pass: met" met "$(state "$p" s1 status)"
assert_not_contains "check failed earlier: not flagged as never failed" "$OUT" "never failed"

# --- persist.sh extend

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
set_state "$p" s1 '.deadline = 1000'
run_stop "$p" s1
assert_eq "extend setup: status deadline" deadline "$(state "$p" s1 status)"
bash "$PERSIST" extend --root "$p" --session s1 --for 2h > /dev/null 2>&1
assert_eq "extend: exits 0" 0 "$?"
assert_eq "extend: status active again" active "$(state "$p" s1 status)"
left=$(( $(state "$p" s1 deadline) - $(date +%s) ))
if [ "$left" -gt 7190 ] && [ "$left" -le 7200 ]; then ok "extend --for 2h: deadline is 2h from now"; else bad "extend --for 2h: deadline is 2h from now" "left=$left"; fi
run_stop "$p" s1
assert_eq "extend: the hook blocks again" block "$(decision)"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
set_state "$p" s1 '.deadline = 1000'
run_stop "$p" s1
bash "$PERSIST" extend --root "$p" --session s1 > /dev/null 2>&1
left=$(( $(state "$p" s1 deadline) - $(date +%s) ))
if [ "$left" -gt 86390 ] && [ "$left" -le 86400 ]; then ok "extend with an expired deadline and no --for: 24h from now"; else bad "extend with an expired deadline and no --for: 24h from now" "left=$left"; fi

new_project
arm "$p" s1 --max-turns 1
set_check "$p" s1 'exit 1'
run_stop "$p" s1
run_stop "$p" s1
assert_eq "extend setup: status max_turns" max_turns "$(state "$p" s1 status)"
before=$(state "$p" s1 deadline)
bash "$PERSIST" extend --root "$p" --session s1 > /dev/null 2>&1
assert_eq "extend with no flags after the turn limit: 1000 more turns" 1001 "$(state "$p" s1 max_turns)"
assert_eq "extend with no flags: a live deadline is kept" "$before" "$(state "$p" s1 deadline)"
bash "$PERSIST" extend --root "$p" --session s1 --max-turns 5 > /dev/null 2>&1
assert_eq "extend --max-turns 5: five more than used" 6 "$(state "$p" s1 max_turns)"

new_project
out=$(bash "$PERSIST" extend --root "$p" --session s1 2>&1)
assert_eq "extend without a goal: exit 1" 1 "$?"
assert_contains "extend without a goal: says so" "$out" "no goal"

# --- resting counts only tasks that are working

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
run_stop "$p" s1 '{"background_tasks":[{"id":"t1","type":"teammate","status":"idle","description":"fix-55"}]}'
assert_eq "idle teammate only: blocks" block "$(decision)"
assert_eq "a blocked stop leaves rest_since at 0" 0 "$(state "$p" s1 rest_since)"
run_stop "$p" s1 '{"background_tasks":[{"id":"t3","type":"subagent","status":"completed"}]}'
assert_eq "completed subagent only: blocks" block "$(decision)"
run_stop "$p" s1 '{"background_tasks":[{"id":"t1","type":"teammate","status":"idle"},{"id":"t2","type":"teammate","status":"running","description":"fix-54"}]}'
assert_eq "one working teammate among idle ones: rests" "" "$(decision)"
assert_contains "rest_on records the working task" "$(state "$p" s1 'rest_on | join(",")')" "teammate:running"
assert_not_contains "rest_on leaves the idle task out" "$(state "$p" s1 'rest_on | join(",")')" "idle"
if [ "$(state "$p" s1 rest_since)" -gt 0 ]; then ok "resting sets rest_since"; else bad "resting sets rest_since" "0"; fi
run_stop "$p" s1 '{"background_tasks":[{"id":"t4","type":"subagent"}]}'
assert_eq "task with no status field counts as working: rests" "" "$(decision)"
run_stop "$p" s1 '{"session_crons":[{"id":"c1","schedule":"5 14 17 12 *","recurring":false,"prompt":"check CI"}]}'
assert_contains "rest_on records a wake-up" "$(state "$p" s1 'rest_on | join(",")')" "wake-up"
out=$(bash "$PERSIST" status --root "$p" --session s1 2>&1)
assert_contains "status shows what it rests on" "$out" "wake-up"

# --- a long rest gets one check-in turn

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
tasks='{"background_tasks":[{"id":"t2","type":"teammate","status":"running","description":"fix-54"}]}'
run_stop "$p" s1 "$tasks"
assert_eq "rest cap setup: rests" "" "$(decision)"
set_state "$p" s1 '.rest_since = (.rest_since - 1900)'
run_stop "$p" s1 "$tasks"
assert_eq "rest longer than rest_max: forces a check-in turn" block "$(decision)"
assert_contains "check-in turn says it rested" "$(reason)" "rested"
assert_contains "check-in turn names what it rested on" "$(reason)" "teammate:running"
assert_eq "check-in turn is counted" 1 "$(state "$p" s1 turns)"
assert_eq "check-in turn does not count as a stall" 0 "$(state "$p" s1 stall_count)"
run_stop "$p" s1 "$tasks"
assert_eq "after the check-in it rests again" "" "$(decision)"

# --- stalls: warn, then pause

new_project
arm "$p" s1
set_check "$p" s1 'echo same; exit 1'
set_state "$p" s1 '.stall_warn = 2 | .stall_stop = 4'
run_stop "$p" s1
assert_not_contains "stall 1: no warning" "$(reason)" "No progress"
run_stop "$p" s1
assert_contains "stall 2 of warn 2: warning" "$(reason)" "No progress"
run_stop "$p" s1
assert_eq "stall 3: still blocks" block "$(decision)"
run_stop "$p" s1
assert_eq "stall 4 of stop 4: lets the session stop" "" "$(decision)"
assert_eq "stall 4 of stop 4: status stalled" stalled "$(state "$p" s1 status)"
assert_contains "stalled: headline in capitals" "$OUT" "PERSIST: GOAL NOT MET - STALLED"
bash "$PERSIST" extend --root "$p" --session s1 > /dev/null 2>&1
assert_eq "extend after a stall: active" active "$(state "$p" s1 status)"
assert_eq "extend after a stall: counter reset" 0 "$(state "$p" s1 stall_count)"

new_project
arm "$p" s1
set_check "$p" s1 'cat marker 2>/dev/null; exit 1'
set_state "$p" s1 '.stall_warn = 2 | .stall_stop = 3'
run_stop "$p" s1
echo "tried approach A" >> "$(sdir "$p" s1)/PROGRESS.md"
run_stop "$p" s1
assert_eq "PROGRESS.md changed: stall counter restarts" 1 "$(state "$p" s1 stall_count)"
echo "new failure text" > "$p/marker"
run_stop "$p" s1
assert_eq "check output changed: stall counter restarts" 1 "$(state "$p" s1 stall_count)"
run_stop "$p" s1
assert_eq "no change: stall counter grows" 2 "$(state "$p" s1 stall_count)"

# --- hook.log keeps one line per stop

new_project
arm "$p" s1
set_check "$p" s1 'test -f done'
run_stop "$p" s1 '{"background_tasks":[{"id":"t1","type":"teammate","status":"idle"},{"id":"t9","type":"shell","status":"running"}]}'
run_stop "$p" s1 '{"background_tasks":[{"id":"t2","type":"subagent","status":"running"}]}'
touch "$p/done"
run_stop "$p" s1
log="$(sdir "$p" s1)/hook.log"
assert_eq "hook.log: one line per stop" 3 "$(wc -l < "$log" | tr -d ' ')"
assert_contains "hook.log: records a block" "$(sed -n 1p "$log")" " block turn=1 rc=1"
assert_contains "hook.log: lists every task it saw, idle and shell included" "$(sed -n 1p "$log")" "teammate:idle,shell:running"
assert_contains "hook.log: records a rest" "$(sed -n 2p "$log")" " rest "
assert_contains "hook.log: records met" "$(sed -n 3p "$log")" " met "

# --- the closing message

new_project
arm "$p" s1
set_check "$p" s1 'test -f done'
set_goal "$p" s1 "OBJ-MARK ship the importer" "LIMIT-MARK never touch prod"
cat > "$(sdir "$p" s1)/PROGRESS.md" << 'PROGRESS'
# Progress

## Done
- DONE-MARK importer handles csv
- wrote the tests

## Next
- NEXT-MARK nothing left
PROGRESS
run_stop "$p" s1
touch "$p/done"
run_stop "$p" s1
msg=$(printf '%s' "$OUT" | jq -r '.systemMessage // empty')
assert_eq "met: first line is the headline in capitals" "PERSIST: GOAL MET" "$(printf '%s\n' "$msg" | sed -n 1p)"
assert_contains "met: names the objective" "$msg" "OBJ-MARK ship the importer"
assert_contains "met: lists what was done" "$msg" "DONE-MARK importer handles csv"
assert_not_contains "met: leaves the Next section out" "$msg" "NEXT-MARK"
assert_contains "met: says how many forced turns" "$msg" "1 forced turn"
assert_contains "met: says how long it took" "$msg" "0h 00m"
assert_contains "met: points at the state folder" "$msg" "$(sdir "$p" s1)"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
set_state "$p" s1 '.deadline = 1000'
run_stop "$p" s1
assert_contains "deadline: headline in capitals" "$OUT" "PERSIST: GOAL NOT MET - DEADLINE REACHED"

new_project
arm "$p" s1 --max-turns 1
set_check "$p" s1 'exit 1'
run_stop "$p" s1
run_stop "$p" s1
assert_contains "turn limit: headline in capitals" "$OUT" "PERSIST: GOAL NOT MET - TURN LIMIT REACHED"

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
echo "which region?" > "$(sdir "$p" s1)/BLOCKED.md"
run_stop "$p" s1
assert_contains "paused: headline in capitals" "$OUT" "PERSIST: PAUSED - CLAUDE NEEDS YOU"
assert_contains "paused: shows the question" "$OUT" "which region?"

# --- after an upgrade mid-session, only the newest version's hook acts

new_project
arm "$p" s1
set_check "$p" s1 'exit 1'
ver=$(jq -r .version "$plugin/.claude-plugin/plugin.json")
lib_ver=$(sed -n 's/^PERSIST_VERSION="\(.*\)"$/\1/p' "$plugin/scripts/lib.sh")
assert_eq "lib.sh and plugin.json carry the same version" "$ver" "$lib_ver"
mine=$(state "$p" s1 owner_version)
if [ "$mine" -gt 0 ] 2> /dev/null; then ok "init stamps the owner version"; else bad "init stamps the owner version" "[$mine]"; fi
run_stop "$p" s1
assert_eq "owner version equal to the hook's: acts" block "$(decision)"
set_state "$p" s1 ".owner_version = $((mine + 1))"
run_stop "$p" s1
assert_eq "a newer version armed the goal: this hook stands down" "" "$OUT"
assert_eq "standing down counts no turn" 1 "$(state "$p" s1 turns)"
bash "$PERSIST" status --root "$p" --session s1 > /dev/null 2>&1
assert_eq "status does not take the goal over" "$((mine + 1))" "$(state "$p" s1 owner_version)"
out=$(bash "$PERSIST" rearm --root "$p" --session s1 2>&1)
assert_eq "rearm takes the goal over for this version" "$mine" "$(state "$p" s1 owner_version)"
assert_contains "rearm prints the status" "$out" "active"
run_stop "$p" s1
assert_eq "after rearm: acts again" block "$(decision)"
set_state "$p" s1 ".owner_version = $((mine - 1))"
run_stop "$p" s1
assert_eq "an older version armed the goal: this hook still acts" block "$(decision)"
set_state "$p" s1 ".owner_version = $((mine + 5))"
bash "$PERSIST" extend --root "$p" --session s1 > /dev/null 2>&1
assert_eq "extend takes the goal over too" "$mine" "$(state "$p" s1 owner_version)"
out=$(bash "$PERSIST" rearm --root "$p" --session nope 2>&1)
assert_contains "rearm without a goal says so" "$out" "no goal"

# --- a state file with only the core fields still works

new_project
mkdir -p "$(sdir "$p" s1)"
now=$(date +%s)
jq -n --argjson n "$now" '{status:"active", started:$n, deadline:($n+3600), max_turns:200, turns:0,
  review_every:5, check_timeout:600, last_check_rc:null, last_event:"armed"}' > "$(sdir "$p" s1)/state.json"
set_check "$p" s1 'echo old; exit 1'
echo "# Goal" > "$(sdir "$p" s1)/GOAL.md"
run_stop "$p" s1
assert_eq "minimal state file: blocks" block "$(decision)"
assert_eq "minimal state file: turn counted" 1 "$(state "$p" s1 turns)"
assert_eq "minimal state file: nothing on stderr" "" "$(cat "$tmp/stderr")"

# --------------------------------------------------------------------------

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
