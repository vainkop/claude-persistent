#!/bin/bash
# lib.sh: helpers shared by persist.sh and stop-hook.sh. Source it, do not run it.
# Written for macOS /bin/bash 3.2. Needs jq.

# Keep in step with "version" in .claude-plugin/plugin.json (a test checks it).
PERSIST_VERSION="1.0.0"

# "1.2.3" -> 10203, so versions compare as numbers.
persist_version_num() {
  local IFS=.
  # shellcheck disable=SC2086
  set -- $1
  echo $((${1:-0} * 10000 + ${2:-0} * 100 + ${3:-0}))
}

# SHA-256 of stdin.
persist_sha_stdin() {
  if command -v shasum > /dev/null 2>&1; then
    shasum -a 256 | cut -d' ' -f1
  elif command -v sha256sum > /dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    cksum | tr ' ' '-'
  fi
}

# SHA-256 of a file, or "none" when the file is missing.
persist_sha_file() {
  [ -f "$1" ] || { echo none; return 0; }
  persist_sha_stdin < "$1"
}

persist_fmt_left() { # seconds -> "3h 05m"
  local s=$1
  [ "$s" -lt 0 ] && s=0
  printf '%dh %02dm' $((s / 3600)) $(((s % 3600) / 60))
}

# Run DIR/check.sh from ROOT with a time limit in seconds.
# Sets CHECK_OUT, CHECK_RC and CHECK_TIMED_OUT.
persist_run_check() { # root dir timeout
  local root=$1 dir=$2 limit=$3
  CHECK_OUT=""
  CHECK_RC=1
  CHECK_TIMED_OUT=0
  if [ ! -f "$dir/check.sh" ]; then
    CHECK_OUT="check.sh is missing from $dir. Write it: it must exit 0 only when the goal in GOAL.md is met."
    return 0
  fi
  if command -v perl > /dev/null 2>&1; then
    # The check gets its own process group, and a timeout kills the whole
    # group. Killing only the top process would leave its children holding the
    # output pipe, and the caller would wait for them.
    CHECK_OUT=$(cd "$root" && perl -e '
      my $t = shift @ARGV;
      my $pid = fork();
      exit 127 unless defined $pid;
      if ($pid == 0) { setpgrp(0, 0); exec @ARGV or exit 127; }
      $SIG{ALRM} = sub { kill "TERM", -$pid; sleep 1; kill "KILL", -$pid; exit 142; };
      alarm $t;
      waitpid($pid, 0);
      my $s = $?;
      exit($s & 127 ? 128 + ($s & 127) : $s >> 8);
    ' "$limit" bash "$dir/check.sh" 2>&1 < /dev/null)
    CHECK_RC=$?
    [ "$CHECK_RC" -eq 142 ] && CHECK_TIMED_OUT=1
  elif command -v timeout > /dev/null 2>&1; then
    CHECK_OUT=$(cd "$root" && timeout -k 2 "$limit" bash "$dir/check.sh" 2>&1 < /dev/null)
    CHECK_RC=$?
    [ "$CHECK_RC" -eq 124 ] && CHECK_TIMED_OUT=1
  else
    CHECK_OUT=$(cd "$root" && bash "$dir/check.sh" 2>&1 < /dev/null)
    CHECK_RC=$?
  fi
  return 0
}

# Record what check.sh looks like, so an edit during the run is visible later.
# The first real version seen is kept as check.armed.sh.
# Sets CHECK_CHANGED=1 when the file differs from the last time it was seen.
persist_track_check() { # dir state
  local dir=$1 state=$2 now_sha sha0 last edits
  CHECK_CHANGED=0
  [ -f "$dir/check.sh" ] || return 0
  # The template that init writes is not a check yet. Do not arm on it.
  grep -q 'check.sh has not been written yet' "$dir/check.sh" 2> /dev/null && return 0
  now_sha=$(persist_sha_file "$dir/check.sh")
  sha0=$(jq -r '.check_sha0 // empty' "$state" 2> /dev/null)
  last=$(jq -r '.check_sha // empty' "$state" 2> /dev/null)
  edits=$(jq -r '.check_edits // 0' "$state" 2> /dev/null)
  case "$edits" in '' | *[!0-9]*) edits=0 ;; esac
  if [ -z "$sha0" ]; then
    cp "$dir/check.sh" "$dir/check.armed.sh" 2> /dev/null
    sha0=$now_sha
  elif [ -n "$last" ] && [ "$last" != "$now_sha" ]; then
    edits=$((edits + 1))
    CHECK_CHANGED=1
  fi
  jq --arg a "$sha0" --arg b "$now_sha" --argjson e "$edits" \
    '.check_sha0 = $a | .check_sha = $b | .check_edits = $e' "$state" > "$state.tmp.$$" 2> /dev/null &&
    mv "$state.tmp.$$" "$state"
  return 0
}
