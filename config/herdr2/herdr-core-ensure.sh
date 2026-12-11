#!/usr/bin/env bash
set -euo pipefail

# Ensure herdr-core (hc) is running with a clean environment.
#
# - Never disturbs an already-running herdr-core daemon or live PTYs.
# - Exits 0 cleanly if hc is not installed on this host.
# - Scrubs agent/Herdr-1 session variables (notably CLAUDE_CODE_CHILD_SESSION)
#   so terminals spawned under herdr-core keep transcript saving enabled and
#   never inherit stale parent session tokens.

hc_bin="${HERDR_CORE_BIN:-${HOME}/.local/bin/hc}"
if [ ! -x "$hc_bin" ]; then
  exit 0
fi

# Strip any leaked agent / Herdr-1 environment variables before starting or
# probing herdr-core.
unset \
  CLAUDECODE \
  CLAUDE_CODE_CHILD_SESSION \
  CLAUDE_CODE_SESSION_ID \
  CLAUDE_CODE_SESSION_ATTENDED \
  CLAUDE_CODE_MESSAGING_SOCKET \
  CLAUDE_CODE_MESSAGING_TOKEN \
  CLAUDE_PID \
  CLAUDE_CODE_ENTRYPOINT \
  AI_AGENT \
  HERDR_ENV \
  HERDR_PANE_ID \
  HERDR_SOCKET_PATH \
  HERDR_TERM_ID \
  HC_TERMINAL_ID

# Construct a predictable PATH so launchd / systemd-started herdr-core sees
# Nix profile binaries, Homebrew (on macOS), shims, and ~/.local/bin.
clean_path=""
append_path_dir() {
  local d="$1"
  [ -d "$d" ] || return 0
  case ":$clean_path:" in
    *":$d:"*) return 0 ;;
  esac
  if [ -z "$clean_path" ]; then
    clean_path="$d"
  else
    clean_path="${clean_path}:$d"
  fi
}

append_path_dir "${HOME}/.local/bin/claude-shim"
append_path_dir "${HOME}/.local/bin/codex-shim"
append_path_dir "${HOME}/.local/bin"
append_path_dir "${HOME}/.nix-profile/bin"
if [ -n "${USER:-}" ]; then
  append_path_dir "/etc/profiles/per-user/${USER}/bin"
fi
append_path_dir "/run/current-system/sw/bin"
append_path_dir "/opt/homebrew/bin"
append_path_dir "/opt/homebrew/sbin"
append_path_dir "/usr/local/bin"
append_path_dir "/usr/bin"
append_path_dir "/bin"
append_path_dir "/usr/sbin"
append_path_dir "/sbin"

export PATH="$clean_path"

if "$hc_bin" server status >/dev/null 2>&1; then
  exit 0
fi

exec "$hc_bin" server start
