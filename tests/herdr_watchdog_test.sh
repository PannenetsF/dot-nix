#!/usr/bin/env bash
# Static and mock-based functional tests for nix-darwin/herdr-watchdog.sh.
# The functional runs use HERDR_WATCHDOG_* seams (mock binary, temp state
# dir, PID lister, ONCE mode) so no real herdr process is touched.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
module="$repo_root/nix-darwin/herdr-watchdog.nix"
script="$repo_root/nix-darwin/herdr-watchdog.sh"

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

assert_contains() {
  grep -Fq -- "$2" "$1" || fail "expected $1 to contain: $2"
}

assert_file() {
  [ -f "$1" ] || fail "expected tracked file: $1"
}

# ---- static checks -------------------------------------------------------

assert_file "$module"
assert_file "$script"
assert_contains "$module" "org.nix-community.home.herdr-watchdog"
assert_contains "$module" "readFile ./herdr-watchdog.sh"
assert_contains "$module" "KeepAlive = true;"
assert_contains "$script" "server live-handoff"
assert_contains "$script" "HERDR_LAUNCHD_DETACH=1"
assert_contains "$script" 'status: running'
assert_contains "$script" '/sessions/'

bash -n "$script" || fail "watchdog script has syntax errors"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -s bash "$script" || fail "shellcheck reported issues"
fi

# ---- functional harness --------------------------------------------------

work="$(mktemp -d)"
# The mock victim sleep is not part of the temp dir; kill it on any exit so a
# failed run does not leak processes for its full lifetime.
trap 'kill "${victim:-0}" 2>/dev/null || true; rm -rf "$work"' EXIT
mock_bin="$work/mockbin"
mock_state="$work/state"
mock_logs="$work/logs"
mkdir -p "$mock_bin" "$mock_state" "$mock_logs"
calls="$work/calls.log"
freeze="$work/freeze"

timeout_bin="$(command -v timeout || command -v gtimeout)"
[ -n "$timeout_bin" ] || fail "need timeout/gtimeout for the functional test"

# Mock herdr:
#   status server   -> hangs while the freeze marker exists (probe timeout
#                      kills it), otherwise reports running
#   server live-handoff -> recorded, succeeds but does not clear the freeze,
#                      so the watchdog must escalate to a forced restart
#   server          -> recorded as the detached respawn; clears the freeze so
#                      the readiness probes then succeed
cat > "$mock_bin/herdr" <<EOF
#!/usr/bin/env bash
set -u
case "\$1" in
  status)
    if [ -f "$freeze" ]; then /bin/sleep 30; fi
    /bin/echo "status: running"
    ;;
  server)
    if [ "\${2:-}" = "live-handoff" ]; then
      /bin/echo "handoff" >> "$calls"
      exit 0
    fi
    /bin/echo "spawn" >> "$calls"
    rm -f "$freeze"
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
EOF
chmod +x "$mock_bin/herdr"

# Substitute placeholders exactly like the Nix module does.
sed \
  -e "s|@HERDR_BIN@|$mock_bin/herdr|g" \
  -e "s|@TIMEOUT_BIN@|$timeout_bin|g" \
  "$script" > "$work/watchdog"
chmod +x "$work/watchdog"

# A stand-in for the frozen production server: the PID lister reports it and
# the watchdog must terminate it during forced restart.
/bin/sleep 300 &
victim=$!

base_env=(
  "HERDR_WATCHDOG_STATE_DIR=$mock_state"
  "HERDR_WATCHDOG_LOG_DIR=$mock_logs"
  "HERDR_WATCHDOG_ONCE=1"
  "HERDR_WATCHDOG_FAIL_THRESHOLD=3"
  "HERDR_WATCHDOG_PROBE_TIMEOUT=5"
  "HERDR_WATCHDOG_HANDOFF_TIMEOUT=5"
  "HERDR_WATCHDOG_KILL_WAIT=3"
  "HERDR_WATCHDOG_READY_WAIT=10"
  "HERDR_WATCHDOG_COOLDOWN=0"
  "HERDR_WATCHDOG_PID_CMD=/bin/echo $victim"
)

run_once() {
  env "${base_env[@]}" "$work/watchdog"
}

# Happy path: no freeze, one cycle must stay quiet and record zero failures.
run_once > "$work/healthy.out"
[ ! -e "$calls" ] || fail "healthy server must not trigger recovery actions"
# shellcheck disable=SC1091
. "$mock_state/state"
[ "$failures" = "0" ] || fail "expected zero failures on healthy server, got $failures"

# PID lister: accept profile symlinks, store paths and bare argv0, but reject
# session servers and shell wrappers whose command line merely contains
# "herdr server". The old pinned-store-path matcher missed live servers after
# a reboot, which would leave a frozen default-session server alive.
cat > "$work/ps.txt" <<'EOF'
  1101 /etc/profiles/per-user/bytedance/bin/herdr server
  1102 /nix/store/abc-herdr-0.9.5/bin/herdr server
  1103 /usr/bin/herdr server --handoff /Users/bytedance/.config/herdr/sessions/night/handoff
  1104 /bin/zsh -c 'herdr server'
  1105 /etc/profiles/per-user/bytedance/bin/herdr
  1106 /bin/bash -c '/nix/store/abc-herdr/bin/herdr server'
EOF
pids="$(env \
  "HERDR_WATCHDOG_STATE_DIR=$mock_state" \
  "HERDR_WATCHDOG_LOG_DIR=$mock_logs" \
  "HERDR_WATCHDOG_PS_FILE=$work/ps.txt" \
  "HERDR_WATCHDOG_PRINT_SERVER_PIDS=1" \
  "$work/watchdog")"
expected_pids=$'1101\n1102'
[ "$pids" = "$expected_pids" ] \
  || fail "PID lister expected '$expected_pids', got '$pids'"

# Freeze: first two cycles count down but must not act yet.
rm -f "$calls"
touch "$freeze"
run_once > "$work/f1.out"
run_once > "$work/f2.out"
[ ! -e "$calls" ] || fail "recovery must not fire before the failure threshold"
# shellcheck disable=SC1091
. "$mock_state/state"
[ "$failures" = "2" ] || fail "expected failures=2 after two frozen probes, got $failures"
kill -0 "$victim" 2>/dev/null || fail "victim must still be alive before escalation"

# Third cycle: handoff fails to unfreeze, so the victim is terminated and a
# fresh server is spawned; readiness probes succeed once the freeze clears.
run_once > "$work/f3.out"
grep -Fxq "handoff" "$calls" || fail "expected a live-handoff attempt before escalation"
grep -Fxq "spawn" "$calls" || fail "expected a forced server respawn"
if kill -0 "$victim" 2>/dev/null; then
  fail "frozen server PID was not terminated during forced restart"
fi
# shellcheck disable=SC1091
. "$mock_state/state"
[ "$failures" = "0" ] || fail "failure counter must reset after recovery, got $failures"
grep -Fq "escalating to forced restart" "$work/f3.out" || fail "missing escalation log line"
grep -Fq "fresh server is serving the API socket" "$work/f3.out" \
  || fail "missing successful respawn log line"

# After recovery the next cycle is healthy and takes no action.
rm -f "$calls"
run_once > "$work/f4.out"
[ ! -e "$calls" ] || fail "no recovery action expected once the server is healthy"

echo "ok: herdr_watchdog_test (static + functional)"
