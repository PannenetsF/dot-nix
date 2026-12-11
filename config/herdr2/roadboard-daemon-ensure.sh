#!/usr/bin/env bash
set -euo pipefail

# Idempotently ensures the roadboard daemon is running with a clean
# environment (no inherited Claude/Herdr session variables), without touching
# an already-running daemon. No-op when roadboard or its config is absent.

ROADBOARD_BIN="${ROADBOARD_BIN:-$HOME/.local/bin/roadboard}"
ROADBOARD_CFG="${ROADBOARD_CFG:-$HOME/.config/roadboard/config.toml}"

if [ ! -x "$ROADBOARD_BIN" ] || [ ! -f "$ROADBOARD_CFG" ]; then
  exit 0
fi

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.nix-profile/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

exec env \
  -u CLAUDECODE \
  -u CLAUDE_CODE_SSE_PORT \
  -u CLAUDE_CODE_ENTRYPOINT \
  -u CLAUDE_CODE_CHILD_SESSION \
  -u HERDR_PANE_ID \
  -u HERDR_WORKSPACE_ID \
  -u HERDR_SOCKET_PATH \
  -u HERDR_SESSION \
  -u HC_TERMINAL_ID \
  -u AI_AGENT \
  "$ROADBOARD_BIN" daemon kick >/dev/null 2>&1
