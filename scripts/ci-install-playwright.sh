#!/usr/bin/env bash
# Install Playwright's browsers (+ system deps) on a hosted CI runner, robust against apt lock contention.
#
# WHY THIS EXISTS (#306): the old inline loop bounded each attempt with `timeout 240`. When apt stalled on a slow
# mirror (observed: a 3 minute stall mid-download), `timeout` killed the Playwright wrapper but the ORPHANED
# `apt-get` it had spawned (via sudo) kept running and kept /var/lib/dpkg/lock-frontend. Every retry then failed in
# seconds with "dpkg frontend lock was locked by /usr/bin/apt-get" and the job died. So between attempts we now
#   1. terminate apt/dpkg processes that were NOT already running when we started (the orphans we created), and
#   2. wait for the apt/dpkg locks to be released (a pre-existing holder such as unattended-upgrades is waited for,
#      never killed),
# and only then retry. Every knob is an env var so the logic is testable without a real apt (see the unit test
# in packages/instrumentation-tests/test/ci-install-playwright.test.ts).
set -uo pipefail

LOCK_FILES=${LOCK_FILES:-"/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock"}
MAX_ATTEMPTS=${MAX_ATTEMPTS:-3}
# An attempt is NOT bounded by wall-clock time (#605): a slow mirror (observed ~100 kB/s, 140 MB of archives) makes a healthy
# download take ~25 minutes, and every fixed or growing per-attempt cap killed it mid-download. Instead an attempt is killed
# only when it makes NO PROGRESS for STALL_TIMEOUT seconds. Progress = the disk usage PROGRESS_CMD reports (apt's archives
# incl. the partial download, apt lists, dpkg's database while packages are unpacked, Playwright's browser cache, and the playwright-download-* temp folders its
# browser zips download into before they are unpacked) changed.
# The step's own timeout-minutes is the overall bound.
STALL_TIMEOUT=${STALL_TIMEOUT:-180}   # seconds without progress before an attempt is killed
WATCH_POLL=${WATCH_POLL:-5}           # seconds between progress probes
KILL_GRACE=${KILL_GRACE:-15}          # seconds between TERM and KILL of a stalled attempt
LOCK_WAIT=${LOCK_WAIT:-120}   # seconds to wait for the locks to free before an attempt
POLL=${POLL:-5}            # seconds between lock probes
BACKOFF=${BACKOFF:-20}        # attempt N sleeps N*BACKOFF after failing
SUDO=${SUDO-sudo}
CONFIGURE_CMD=${CONFIGURE_CMD-"$SUDO dpkg --configure -a"}  # deliberately NOT time-bounded: killing it leaves dpkg "interrupted" and fails the next attempt
PROGRESS_CMD=${PROGRESS_CMD-"$SUDO du -sk /var/cache/apt/archives /var/lib/apt/lists /var/lib/dpkg $HOME/.cache/ms-playwright ${TMPDIR:-/tmp}/playwright-download-*"}
INSTALL_CMD=${INSTALL_CMD:-pnpm --filter @bugsee/instrumentation-tests exec playwright install --with-deps chromium firefox webkit}

# PIDs (one per line) holding any of the lock files open.
holders() {
  # shellcheck disable=SC2086
  $SUDO fuser $LOCK_FILES 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -un
}

command -v fuser >/dev/null 2>&1 || { echo "fuser (psmisc) is required to probe the apt/dpkg locks" >&2; exit 1; }

BASELINE=$(holders)

# True when $1 is, or descends from, a process that held a lock before we started (e.g. dpkg spawned by
# unattended-upgrades): those belong to someone else and must never be killed.
is_baseline_family() {
  local pid=$1 depth=0
  while [ -n "$pid" ] && [ "$pid" -gt 1 ] && [ "$depth" -lt 32 ]; do
    printf '%s\n' "$BASELINE" | grep -qx "$pid" && return 0
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    depth=$((depth + 1))
  done
  return 1
}

wait_for_locks() {
  local waited=0
  while [ -n "$(holders)" ]; do
    if [ "$waited" -ge "$LOCK_WAIT" ]; then
      echo "apt/dpkg locks still held after ${LOCK_WAIT}s: $(holders | tr '\n' ' ')"
      return 1
    fi
    echo "waiting for apt/dpkg locks held by: $(holders | tr '\n' ' ')"
    sleep "$POLL"
    waited=$((waited + POLL))
  done
}

ORPHAN_COMM=${ORPHAN_COMM:-"apt-get apt dpkg"}   # process names an orphan of our install can have
SCRIPT_START=$(date +%s)

# True when $1 is a process an attempt of ours can have orphaned: an apt/dpkg tool that started after this script did (an
# orphan can outlive a reap pass, so the window is the whole run, not one attempt). An unrelated tool is never touched, but an apt/dpkg run that merely
# started mid-script (e.g. apt-daily) cannot be told apart from our own orphan and may be reaped: accepted, very unlikely.
is_attempt_orphan() {
  local pid=$1 comm age
  comm=$(ps -o comm= -p "$pid" 2>/dev/null | tr -d ' ')
  case " $ORPHAN_COMM " in *" $comm "*) ;; *) return 1 ;; esac
  age=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')
  [ -n "$age" ] && [ "$age" -le $(($(date +%s) - SCRIPT_START + 1)) ]
}

# Terminate the apt/dpkg processes orphaned by killing a stalled attempt. Never one that predates the script, descends from one
# that did, or started before this script (those belong to someone else).
kill_orphans() {
  local pid
  for pid in $(holders); do
    if ! is_baseline_family "$pid" && is_attempt_orphan "$pid"; then
      echo "terminating orphaned lock holder $pid"
      $SUDO kill -TERM "$pid" 2>/dev/null || true
      sleep 2
      $SUDO kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

# A number that changes whenever the install makes progress (the sum of the first column of PROGRESS_CMD's output).
progress() {
  # shellcheck disable=SC2086
  $PROGRESS_CMD 2>/dev/null | awk '{ s += $1 } END { print s + 0 }'
}

# Run one install attempt; kill it (its whole process group) if it stalls. Returns the install's status, or 1 when killed.
run_attempt() {
  local pid last cur stalled_since=$SECONDS
  # job control: the background job gets its own process group, so a kill reaches pnpm -> node -> sudo, not just the wrapper
  set -m
  # shellcheck disable=SC2086
  $INSTALL_CMD &
  pid=$!
  set +m
  last=$(progress)
  while kill -0 "$pid" 2>/dev/null; do
    sleep "$WATCH_POLL"
    cur=$(progress)
    if [ "$cur" != "$last" ]; then
      last=$cur
      stalled_since=$SECONDS
    elif [ $((SECONDS - stalled_since)) -ge "$STALL_TIMEOUT" ] && kill -0 "$pid" 2>/dev/null; then
      echo "no install progress for ${STALL_TIMEOUT}s: killing the attempt"
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      sleep "$KILL_GRACE"
      kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 1
    fi
  done
  wait "$pid"
}

attempt=1
while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  wait_for_locks || true
  if run_attempt; then exit 0; fi
  echo "Playwright install failed (attempt $attempt)"
  [ "$attempt" -lt "$MAX_ATTEMPTS" ] || break
  kill_orphans
  [ -z "$CONFIGURE_CMD" ] || $CONFIGURE_CMD || true
  sleep $((attempt * BACKOFF))
  attempt=$((attempt + 1))
done
exit 1
