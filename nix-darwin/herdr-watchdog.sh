# User-level watchdog for the headless herdr server. The server is a run-once
# detached daemon (see herdr's platform/macos/launchd_spawn.rs), NOT a
# KeepAlive job: a frozen main loop -- observed 2026-12-04, when a TUI client
# stopped reading and the traex.7 server queued frames until EMFILE blocked
# its API socket for ~12h -- never self-recovers. This script probes the API
# socket and runs a tiered recovery:
#   1. live-handoff (preserves panes) after three failed probes;
#   2. SIGTERM/SIGKILL of the default-session server plus a fresh detached
#      spawn if the handoff cannot unblock the frozen process.
# Only the default session is supervised. Session servers live under
# ~/.config/herdr/sessions/<name>/ and are excluded by the PID query.
#
# This file is tracked standalone so tests/herdr_watchdog_test.sh can execute
# it directly with mock seams; herdr-watchdog.nix substitutes the two
# @PLACEHOLDER@ absolute paths via builtins.replaceStrings.
#
# launchd gives user agents a bare PATH, so every external command is
# absolute; timeout is pinned to nixpkgs coreutils.
set -uo pipefail

herdr_bin="${HERDR_WATCHDOG_BIN:-@HERDR_BIN@}"
timeout_bin="@TIMEOUT_BIN@"
state_dir="${HERDR_WATCHDOG_STATE_DIR:-$HOME/.local/state/herdr-watchdog}"
log_dir="${HERDR_WATCHDOG_LOG_DIR:-$HOME/Library/Logs/herdr-watchdog}"
interval="${HERDR_WATCHDOG_INTERVAL:-30}"
fail_threshold="${HERDR_WATCHDOG_FAIL_THRESHOLD:-3}"
probe_timeout="${HERDR_WATCHDOG_PROBE_TIMEOUT:-12}"
handoff_timeout="${HERDR_WATCHDOG_HANDOFF_TIMEOUT:-25}"
kill_wait="${HERDR_WATCHDOG_KILL_WAIT:-15}"
ready_wait="${HERDR_WATCHDOG_READY_WAIT:-40}"
cooldown="${HERDR_WATCHDOG_COOLDOWN:-300}"
once="${HERDR_WATCHDOG_ONCE:-0}"
# Test seam: override the default-session server PID lister.
pid_cmd="${HERDR_WATCHDOG_PID_CMD:-}"
# Test seam: feed fake `ps -axo pid=,args=` output.
ps_file="${HERDR_WATCHDOG_PS_FILE:-}"
state_file="$state_dir/state"

mkdir -p "$state_dir" "$log_dir"

log() {
  /bin/echo "$(/bin/date -u +%FT%TZ) $1 herdr-watchdog: $2"
}

notify() {
  # Notification Center is independent of the frozen herdr socket.
  "$timeout_bin" 10 /usr/bin/osascript \
    -e "display notification \"$2\" with title \"herdr watchdog\" subtitle \"$1\"" \
    >/dev/null 2>&1 || true
}

load_state() {
  failures=0
  cooldown_until=0
  # shellcheck disable=SC1090
  [ -f "$state_file" ] && . "$state_file"
}

save_state() {
  /bin/echo "failures=$failures" > "$state_file.tmp"
  /bin/echo "cooldown_until=$cooldown_until" >> "$state_file.tmp"
  /bin/mv -f "$state_file.tmp" "$state_file"
}

probe_server() {
  local out
  out="$("$timeout_bin" "$probe_timeout" "$herdr_bin" status server 2>&1)" || return 1
  /usr/bin/grep -Fq "status: running" <<<"$out"
}

# Production lister: the process whose OWN argv starts with herdr server.
# The executable may be a Home Manager profile symlink, a /nix/store path, or
# bare `herdr`, so matching the pinned store path misses live servers after a
# reboot (observed 2026-12-07: server ran /etc/profiles/.../herdr while the
# old awk only matched /nix/store/.../bin/herdr). Requiring argv[0]=herdr and
# argv[1]=server avoids killing shells that merely contain "herdr server" in
# a -c string. Session servers carry /sessions/<name>/ in their arguments.
default_server_pids() {
  {
    if [ -n "$ps_file" ]; then
      /bin/cat "$ps_file"
    else
      /bin/ps -axo pid=,args=
    fi
  } | /usr/bin/awk '
    $2 ~ /(^|\/)herdr$/ && $3 == "server" && $0 !~ /\/sessions\// { print $1 }
  '
}

list_server_pids() {
  if [ -n "$pid_cmd" ]; then
    /bin/sh -c "$pid_cmd"
  else
    default_server_pids
  fi
}

spawn_server() {
  # HERDR_LAUNCHD_DETACH is herdr's own launchd-job contract
  # (platform/macos/launchd_spawn.rs): the server forks, the child calls
  # setsid() and keeps serving, while the parent exits immediately. The
  # replacement therefore outlives this agent exactly like a server started
  # by an interactive `herdr` client.
  (
    HERDR_LAUNCHD_DETACH=1 exec "$herdr_bin" server
  ) </dev/null >>"$log_dir/spawn.log" 2>&1 &
}

wait_until_ready() {
  local waited=0
  while [ "$waited" -lt "$ready_wait" ]; do
    if probe_server; then
      return 0
    fi
    /bin/sleep 2
    waited=$((waited + 2))
  done
  return 1
}

recover() {
  log "WARN" "server unresponsive after $fail_threshold probes; trying live handoff"
  notify "herdr 卡死" "尝试 live-handoff 保 pane 重启"
  "$timeout_bin" "$handoff_timeout" "$herdr_bin" server live-handoff \
    >>"$log_dir/recovery.log" 2>&1 || true
  /bin/sleep 5
  if probe_server; then
    log "INFO" "recovered via live handoff; panes preserved"
    notify "herdr 已恢复" "live-handoff 成功，pane 已保留"
    return 0
  fi

  log "WARN" "live handoff failed; escalating to forced restart"
  notify "herdr 卡死" "handoff 无效，强制重启（pane 可能丢失）"
  local pids pid alive waited
  pids="$(list_server_pids)"
  if [ -n "$pids" ]; then
    # shellcheck disable=SC2086
    /bin/kill -TERM $pids 2>/dev/null || true
    waited=0
    while [ "$waited" -lt "$kill_wait" ]; do
      /bin/sleep 1
      waited=$((waited + 1))
      alive=""
      for pid in $pids; do
        /bin/kill -0 "$pid" 2>/dev/null && alive="$alive $pid"
      done
      [ -z "$alive" ] && break
      pids="$alive"
    done
    if [ -n "$pids" ]; then
      log "WARN" "SIGTERM timed out; sending SIGKILL to:$pids"
      # shellcheck disable=SC2086
      /bin/kill -KILL $pids 2>/dev/null || true
      /bin/sleep 2
    fi
  else
    log "WARN" "no default-session server process found; spawning anyway"
  fi

  spawn_server
  if wait_until_ready; then
    log "INFO" "fresh server is serving the API socket"
    notify "herdr 已恢复" "强制重启完成，API 已恢复"
  else
    log "ERROR" "fresh server did not become ready within ${ready_wait}s; manual intervention required"
    notify "herdr 未恢复" "强制重启后 API 仍不可用，需要人工处理"
  fi
}

run_cycle() {
  load_state
  local now
  now="$(/bin/date +%s)"
  if [ "$now" -lt "$cooldown_until" ]; then
    return
  fi
  if probe_server; then
    if [ "$failures" -ne 0 ]; then
      log "INFO" "probe healthy again; clearing failure counter ($failures -> 0)"
    fi
    failures=0
    cooldown_until=0
    save_state
    return
  fi

  failures=$((failures + 1))
  log "WARN" "API probe failed ($failures/$fail_threshold)"
  if [ "$failures" -ge "$fail_threshold" ]; then
    recover || true
    failures=0
    cooldown_until=$((now + cooldown))
  fi
  save_state
}

if [ "${HERDR_WATCHDOG_PRINT_SERVER_PIDS:-0}" = "1" ]; then
  list_server_pids
  exit 0
fi

if [ "$once" = "1" ]; then
  run_cycle
else
  trap 'log "INFO" "received termination signal; exiting"; exit 0' TERM INT
  log "INFO" "watchdog started (bin=$herdr_bin interval=${interval}s threshold=$fail_threshold)"
  while true; do
    run_cycle
    /bin/sleep "$interval"
  done
fi
