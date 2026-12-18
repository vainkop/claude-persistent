#!/bin/bash
# persist.sh: create, show, check, extend or stop the persist goal of one
# Claude Code session.
#
#   persist.sh init   --root DIR --session ID [--for 24h] [--max-turns 1000]
#                     [--review-every 5] [--check-timeout 600]
#   persist.sh check  --root DIR --session ID
#   persist.sh status --root DIR --session ID
#   persist.sh rearm  --root DIR --session ID
#   persist.sh extend --root DIR --session ID [--for 8h] [--max-turns 500]
#   persist.sh off    --root DIR --session ID
#
# State lives in DIR/.persist/ID/. The Stop hook (stop-hook.sh) reads it.
# Written for macOS /bin/bash 3.2. Needs jq.
set -u

die() { printf 'persist: %s\n' "$1" >&2; exit "${2:-1}"; }

command -v jq > /dev/null 2>&1 || die "jq is required (brew install jq / apt install jq)"

# shellcheck source=lib.sh
. "$(cd "$(dirname "$0")" && pwd)/lib.sh"

cmd=${1:-}
[ $# -gt 0 ] && shift

root=""
sid=""
span="24h"
span_given=0
max_turns=1000
turns_given=0
review_every=5
check_timeout=600

while [ $# -gt 0 ]; do
  case "$1" in
    --root) root=${2:-}; shift 2 ;;
    --session) sid=${2:-}; shift 2 ;;
    --for) span=${2:-}; span_given=1; shift 2 ;;
    --max-turns) max_turns=${2:-}; turns_given=1; shift 2 ;;
    --review-every) review_every=${2:-}; shift 2 ;;
    --check-timeout) check_timeout=${2:-}; shift 2 ;;
    *) die "unknown argument: $1" 2 ;;
  esac
done

[ -n "$root" ] || die "--root is required" 2
[ -n "$sid" ] || die "--session is required" 2
[ -d "$root" ] || die "root is not a directory: $root" 2
# The session id becomes a directory name. Keep it to one safe path segment.
case "$sid" in
  *[!A-Za-z0-9._-]* | .* ) die "bad session id: $sid" 2 ;;
esac

dir="$root/.persist/$sid"
state="$dir/state.json"

is_uint() { case "$1" in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac; }

# "90m" / "6h" / "2d" -> seconds on stdout; non-zero exit when it does not parse.
span_seconds() {
  local num unit
  num=${1%[mhd]}
  unit=${1#"$num"}
  is_uint "$num" || return 1
  [ "$num" -gt 0 ] || return 1
  case "$unit" in
    m) echo $((num * 60)) ;;
    h) echo $((num * 3600)) ;;
    d) echo $((num * 86400)) ;;
    *) return 1 ;;
  esac
}

fmt_date() { date -r "$1" '+%Y-%m-%d %H:%M' 2> /dev/null || date -d "@$1" '+%Y-%m-%d %H:%M'; }

field() { # name default: a number from state.json
  local v
  v=$(jq -r ".$1 // empty" "$state" 2> /dev/null)
  if is_uint "$v"; then echo "$v"; else echo "$2"; fi
}

need_goal() { [ -f "$state" ] || die "no goal for this session ($dir)" 1; }

# When a session upgrades the plugin and loads the skill again, the old
# version's Stop hook stays registered next to the new one. Each hook stands
# down when a newer version has taken the goal over, so only one acts.
# init, rearm and extend take it over; status only reads.
own_version=$(persist_version_num "$PERSIST_VERSION")
take_over() {
  jq --argjson v "$own_version" '.owner_version = $v' "$state" > "$state.tmp.$$" &&
    mv "$state.tmp.$$" "$state"
}

do_init() {
  local secs now
  secs=$(span_seconds "$span") || die "bad --for value '$span' (use 90m, 6h or 2d)" 2
  is_uint "$max_turns" && [ "$max_turns" -gt 0 ] || die "bad --max-turns '$max_turns'" 2
  is_uint "$review_every" && [ "$review_every" -gt 0 ] || die "bad --review-every '$review_every'" 2
  # The Stop hook itself is cancelled at 900s (SKILL.md). A cancelled hook makes
  # no decision, so the session would stop. Keep the check well inside that.
  is_uint "$check_timeout" && [ "$check_timeout" -gt 0 ] && [ "$check_timeout" -le 840 ] ||
    die "bad --check-timeout '$check_timeout' (1 to 840 seconds)" 2
  now=$(date +%s)

  # A new goal replaces the old one. Keep the old files for reference.
  if [ -f "$state" ]; then
    mkdir -p "$dir/history/$now"
    for f in GOAL.md PROGRESS.md check.sh check.armed.sh state.json BLOCKED.md BLOCKED.last.md; do
      [ -e "$dir/$f" ] && mv "$dir/$f" "$dir/history/$now/"
    done
  fi
  mkdir -p "$dir" || die "cannot create $dir"

  # rest_max: seconds of unbroken rest before one check-in turn.
  # stall_warn / stall_stop: forced turns with no visible progress before a
  # warning, and before the run is paused.
  jq -n \
    --argjson started "$now" \
    --argjson deadline $((now + secs)) \
    --argjson max_turns "$max_turns" \
    --argjson review_every "$review_every" \
    --argjson check_timeout "$check_timeout" \
    '{status: "active", started: $started, deadline: $deadline,
      max_turns: $max_turns, turns: 0, review_every: $review_every,
      check_timeout: $check_timeout, last_check_rc: null, last_event: "armed",
      rest_max: 1800, rest_since: 0, rest_on: [],
      stall_warn: 5, stall_stop: 15, stall_count: 0, stall_hash: "",
      check_edits: 0, fail_seen: false}' \
    > "$state" || die "cannot write $state"
  take_over

  cat > "$dir/GOAL.md" << 'EOF'
# Goal

## Objective
<one or two sentences: the result that must exist when this is done>

## Acceptance
<what check.sh verifies, one line per condition>

## Non-goals
<what stays out of scope, so the work does not grow>

## Constraints
<limits: files or systems not to touch, approvals needed, style rules>
EOF

  cat > "$dir/PROGRESS.md" << 'EOF'
# Progress

## Done

## Next

## Assumptions
<what the current approach relies on; mark the ones proven wrong>

## Dead ends

## Goal changes
<time, what the user changed, what was edited in GOAL.md or check.sh>
EOF

  cat > "$dir/check.sh" << 'EOF'
#!/bin/bash
# Acceptance check. Runs from the project root. Exit 0 only when the goal is met.
echo "check.sh has not been written yet"
exit 1
EOF

  # Keep session state out of commits without touching the tracked .gitignore.
  if exclude=$(git -C "$root" rev-parse --git-path info/exclude 2> /dev/null); then
    case "$exclude" in /*) ;; *) exclude="$root/$exclude" ;; esac
    mkdir -p "$(dirname "$exclude")"
    grep -qxF '.persist/' "$exclude" 2> /dev/null || printf '.persist/\n' >> "$exclude"
  fi

  printf 'persist armed\n'
  printf 'state dir: %s\n' "$dir"
  printf 'deadline:  %s (%s from now)\n' "$(fmt_date $((now + secs)))" "$(persist_fmt_left "$secs")"
  printf 'max turns: %s, review every %s turns, check timeout %ss\n' "$max_turns" "$review_every" "$check_timeout"
  printf 'next: write GOAL.md and check.sh in the state dir\n'
}

# Run the acceptance check the way the hook does, and record the result.
# Exits with the check's own exit code. Never ends the goal: the hook does that.
do_check() {
  need_goal
  local limit
  limit=$(field check_timeout 600)
  [ "$limit" -gt 840 ] && limit=840
  persist_track_check "$dir" "$state"
  persist_run_check "$root" "$dir" "$limit"
  [ -n "$CHECK_OUT" ] && printf '%s\n' "$CHECK_OUT"
  [ "$CHECK_TIMED_OUT" -eq 1 ] && printf 'persist: check.sh timed out after %ss\n' "$limit" >&2
  jq --argjson rc "$CHECK_RC" \
    '.last_check_rc = $rc | if $rc != 0 then .fail_seen = true else . end' \
    "$state" > "$state.tmp.$$" && mv "$state.tmp.$$" "$state"
  exit "$CHECK_RC"
}

do_status() {
  if [ ! -f "$state" ]; then
    printf 'persist: no goal for this session (%s)\n' "$dir"
    others=$(ls -1 "$root/.persist" 2> /dev/null | grep -vxF "$sid")
    [ -n "$others" ] && printf 'other sessions with state in this project:\n%s\n' "$others"
    return 0
  fi
  local now left rest_since stall edits
  now=$(date +%s)
  left=$(($(field deadline 0) - now))
  printf 'status:     %s\n' "$(jq -r '.status' "$state")"
  printf 'turns:      %s of %s\n' "$(field turns 0)" "$(field max_turns 0)"
  printf 'time left:  %s\n' "$(persist_fmt_left "$left")"
  printf 'last check: exit %s\n' "$(jq -r '.last_check_rc // "not run"' "$state")"
  printf 'last event: %s\n' "$(jq -r '.last_event' "$state")"
  rest_since=$(field rest_since 0)
  if [ "$rest_since" -gt 0 ]; then
    printf 'resting on: %s (for %s min)\n' "$(jq -r '(.rest_on // []) | join(", ")' "$state")" $(((now - rest_since) / 60))
  fi
  stall=$(field stall_count 0)
  [ "$stall" -gt 1 ] && printf 'no progress: %s forced turns in a row (pause at %s)\n' "$stall" "$(field stall_stop 15)"
  edits=$(field check_edits 0)
  [ "$edits" -gt 0 ] && printf 'check.sh:   edited %s time(s) since armed, armed copy is check.armed.sh\n' "$edits"
  printf 'state dir:  %s\n' "$dir"
  [ -f "$dir/BLOCKED.md" ] && printf 'BLOCKED.md is present: the session is waiting for the user\n'
  return 0
}

# Bring back a goal that ended on a limit or a stall, or give a live one more room.
#   --for SPAN      new deadline, counted from now
#   --max-turns N   N more forced turns than already used
# With no flags: an expired deadline becomes 24h from now, and a used-up turn
# limit gets 1000 more.
do_extend() {
  need_goal
  local now turns deadline limit secs
  now=$(date +%s)
  turns=$(field turns 0)
  deadline=$(field deadline 0)
  limit=$(field max_turns 1000)

  if [ "$span_given" -eq 1 ]; then
    secs=$(span_seconds "$span") || die "bad --for value '$span' (use 90m, 6h or 2d)" 2
    deadline=$((now + secs))
  elif [ "$deadline" -le "$now" ]; then
    deadline=$((now + 86400))
  fi

  if [ "$turns_given" -eq 1 ]; then
    is_uint "$max_turns" && [ "$max_turns" -gt 0 ] || die "bad --max-turns '$max_turns'" 2
    limit=$((turns + max_turns))
  elif [ "$turns" -ge "$limit" ]; then
    limit=$((turns + 1000))
  fi

  jq --argjson d "$deadline" --argjson m "$limit" \
    --argjson v "$own_version" \
    '.status = "active" | .deadline = $d | .max_turns = $m
     | .stall_count = 0 | .stall_hash = "" | .rest_since = 0
     | .owner_version = $v | .last_event = "extended by the user"' \
    "$state" > "$state.tmp.$$" && mv "$state.tmp.$$" "$state" || die "cannot update $state"

  printf 'persist: active\n'
  printf 'deadline:  %s (%s from now)\n' "$(fmt_date "$deadline")" "$(persist_fmt_left $((deadline - now)))"
  printf 'turns:     %s used, limit %s\n' "$turns" "$limit"
}

# For a session that loaded the skill again (after a resume or an upgrade):
# this version's hook takes the goal over, then the status is shown.
do_rearm() {
  if [ ! -f "$state" ]; then
    printf 'persist: no goal for this session (%s)\n' "$dir"
    return 0
  fi
  take_over
  do_status
}

do_off() {
  [ -f "$state" ] || { printf 'persist: no goal for this session\n'; return 0; }
  jq '.status = "off" | .last_event = "turned off by the user"' "$state" > "$state.tmp.$$" &&
    mv "$state.tmp.$$" "$state" || die "cannot update $state"
  printf 'persist: off. State kept in %s\n' "$dir"
}

case "$cmd" in
  init) do_init ;;
  check) do_check ;;
  status) do_status ;;
  rearm) do_rearm ;;
  extend) do_extend ;;
  off) do_off ;;
  *) die "usage: persist.sh init|check|status|rearm|extend|off --root DIR --session ID [options]" 2 ;;
esac
