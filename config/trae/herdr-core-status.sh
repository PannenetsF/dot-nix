#!/bin/sh
# Report TRAE CLI (traex) lifecycle state to herdr-core via OSC 7501.
# Strictly a no-op outside herdr-core terminals (no HC_TERMINAL_ID).
[ -n "${HC_TERMINAL_ID:-}" ] || exit 0

event="${1:-}"
state=""
kind=""

case "$event" in
  session)  state="idle" ;;
  working)  state="working" ;;
  done)     state="done" ;;
  blocked)  state="blocked"; kind="question" ;;
  notification)
    payload="$(cat 2>/dev/null || true)"
    case "$payload" in
      *permission*|*approval*) state="blocked"; kind="permission" ;;
      *idle_prompt*)           state="done" ;;
      *auth*)                  state="blocked"; kind="auth" ;;
      *)                       state="blocked"; kind="question" ;;
    esac
    ;;
  *) exit 0 ;;
esac

# Find the controlling PTY of the hc terminal (hooks may run without /dev/tty).
tty_dev=""
if ( : >/dev/tty ) 2>/dev/null; then
  tty_dev="/dev/tty"
else
  pid="$$"
  i=0
  while [ "$i" -lt 10 ] && [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; do
    line="$(ps -o ppid=,tty= -p "$pid" 2>/dev/null || true)"
    ppid="$(printf '%s' "$line" | awk '{print $1}')"
    tname="$(printf '%s' "$line" | awk '{print $2}')"
    case "$tname" in
      ""|"?"|"??") ;;
      /*) [ -w "$tname" ] && { tty_dev="$tname"; break; } ;;
      *)  [ -w "/dev/$tname" ] && { tty_dev="/dev/$tname"; break; } ;;
    esac
    [ "$ppid" = "$pid" ] && break
    pid="$ppid"
    i=$((i + 1))
  done
fi

[ -n "$tty_dev" ] || exit 0

if [ -n "$kind" ]; then
  printf '\033]7501;state=%s:kind=%s:app=traex\033\\' "$state" "$kind" >"$tty_dev" 2>/dev/null || true
else
  printf '\033]7501;state=%s:app=traex\033\\' "$state" >"$tty_dev" 2>/dev/null || true
fi
exit 0
