#!/usr/bin/env python3
"""Report OSC 7577 resume records for local herdr-core (hc) agent terminals.

herdr-core (hc >= 0.1.23) restores `--keep` terminals after a restart or reboot
using OSC 7577 records persisted in `terminals.json` (`resume.words`). Neither
Claude Code nor Codex emits OSC 7577 on its own; on Linux hosts running Ovis,
Ovis's background sweeper supplies them, whereas local macOS hosts running
herdr-core + herdr-app have no emitter.

This daemon mirrors Ovis's OSC 7577 reporter for local kept terminals:
- Queries local herdr-core over its Unix JSON-RPC socket (`terminal.list`).
- Resolves the active session/thread ID for Claude Code (`sessions/<pid>.json`,
  with CLI `--resume` fallback) and Codex (CLI `resume <id>`, open rollout fd,
  or read-only `state_5.sqlite` unique match).
- Reads `OSC7577_TOKEN` from the foreground process environment (`ps eww` on
  macOS, `/proc/<pid>/environ` on Linux), verifies both the shell and agent
  share the same TTY and the foreground PID has not changed, signs the OSC 7577
  payload with SHA-256, and writes it non-blockingly to the PTY.
"""

from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from typing import Any


UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{22,64}$")
CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
ROLLOUT_UUID_RE = re.compile(
    r"rollout-.*-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$"
)
AGY_CONV_DB_RE = re.compile(
    r"^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.db$"
)
DARWIN_TTY_RE = re.compile(r"^ttys\d+$")
LINUX_TTY_RE = re.compile(r"^/dev/pts/\d+$")
ENV_SPLIT_RE = re.compile(r"(?<= )(?=[A-Za-z_][A-Za-z0-9_]*=)")

MAX_OSC_BYTES = 2048
MAX_ARGV_LEN = 64

# Claude Code flags that take a separate value argument (when not `--flag=val`).
CLAUDE_VALUE_FLAGS = {
    "--add-dir",
    "--agent",
    "--agents",
    "--allowed-tools",
    "--allowedTools",
    "--append-system-prompt",
    "--append-system-prompt-file",
    "--betas",
    "--channels",
    "--debug",
    "--debug-file",
    "--disallowed-tools",
    "--disallowedTools",
    "--effort",
    "--fallback-model",
    "--file",
    "--max-budget-usd",
    "--max-thinking-tokens",
    "--max-turns",
    "--mcp-config",
    "--model",
    "--name",
    "-n",
    "--permission-mode",
    "--permission-prompt-tool",
    "--plugin-dir",
    "--plugin-dir-no-mcp",
    "--plugin-url",
    "--settings",
    "--setting-sources",
    "--system-prompt",
    "--system-prompt-file",
    "--teammate-mode",
    "--thinking",
    "--thinking-display",
    "--tools",
    "--worktree",
    "-w",
}

# Claude Code flags stripped when constructing `--resume <id>`.
CLAUDE_DROP_VALUE_FLAGS = {
    "--resume",
    "-r",
    "--session-id",
    "--from-pr",
    "--resume-session-at",
}
CLAUDE_DROP_BOOL_FLAGS = {
    "--continue",
    "-c",
    "--fork-session",
    "--teleport",
    "--init",
    "--init-only",
    "--maintenance",
}
CLAUDE_NON_INTERACTIVE_FLAGS = {
    "-p",
    "--print",
    "--version",
    "-v",
    "--help",
    "-h",
    "--routine",
}

# Codex flags preserved on `codex resume ... <thread_id>`.
CODEX_VALUE_FLAGS = {
    "-a",
    "--ask-for-approval",
    "-c",
    "--config",
    "-m",
    "--model",
    "-p",
    "--profile",
    "-s",
    "--sandbox",
    "--add-dir",
    "--local-provider",
    "--enable",
    "--disable",
}
CODEX_BOOL_FLAGS = {
    "--full-auto",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "--search",
    "--oss",
    "--no-alt-screen",
}
CODEX_DROP_VALUE_FLAGS = {
    "-C",
    "--cd",
    "--remote",
    "-i",
    "--image",
}
CODEX_DROP_BOOL_FLAGS = {
    "--last",
    "--all",
}
CODEX_NON_INTERACTIVE_SUBCMDS = {
    "exec",
    "e",
    "app-server",
    "mcp",
    "mcp-server",
    "login",
    "logout",
    "completion",
    "doctor",
    "features",
    "cloud",
    "debug",
    "sandbox",
    "apply",
    "review",
    "help",
}

# Antigravity CLI (`agy`) flags preserved on `agy ... --conversation <id>`.
AGY_VALUE_FLAGS = {
    "--add-dir",
    "--agent",
    "--effort",
    "--log-file",
    "--mode",
    "--model",
    "--project",
    "--settings",
}
AGY_BOOL_FLAGS = {
    "--dangerously-skip-permissions",
    "--remote-agent",
    "--remote-control",
    "--sandbox",
}
AGY_DROP_VALUE_FLAGS = {
    "--conversation",
    "-r",
    "--resume",
    "-i",
    "--prompt-interactive",
}
AGY_DROP_BOOL_FLAGS = {
    "-c",
    "--continue",
    "--new-project",
}
AGY_NON_INTERACTIVE_FLAGS = {
    "-p",
    "--print",
    "--prompt",
    "--hub",
    "--hub-port",
    "--version",
    "-v",
    "--help",
    "-h",
}
AGY_NON_INTERACTIVE_SUBCMDS = {
    "acp",
    "agent",
    "agents",
    "changelog",
    "conversations",
    "help",
    "install",
}


def is_valid_uuid(value: Any) -> bool:
    return isinstance(value, str) and bool(UUID_RE.match(value))


def is_safe_abs_path(value: Any) -> bool:
    return isinstance(value, str) and value.startswith("/") and not CTRL_RE.search(value)


def format_osc7577(
    pid: int,
    now_sec: int,
    token: str,
    *,
    argv: list[str] | None = None,
    cwd: str | None = None,
    clear: bool = False,
) -> str | None:
    """Build a signed OSC 7577 sequence matching herdr-core / Ovis `pVt`."""
    if not isinstance(token, str) or not TOKEN_RE.match(token):
        return None
    if not isinstance(pid, int) or pid <= 0:
        return None

    parts = [f"pid={pid}", f"time={int(now_sec)}"]
    if clear:
        parts.append("clear=1")
    else:
        if not argv or len(argv) > MAX_ARGV_LEN:
            return None
        cmd0 = argv[0]
        if not cmd0 or cmd0.startswith("-") or ("/" in cmd0 and not cmd0.startswith("/")):
            return None
        if any(not isinstance(a, str) or CTRL_RE.search(a) for a in argv):
            return None
        if not is_safe_abs_path(cwd):
            return None
        assert cwd is not None
        enc = lambda s: base64.b64encode(s.encode("utf-8")).decode("ascii")
        parts.append("argv=" + ",".join(enc(a) for a in argv))
        parts.append("cwd=" + enc(cwd))

    body = ":".join(parts)
    mac = hashlib.sha256(f"{body}:{token}".encode("utf-8")).hexdigest()
    seq = f"\x1b]7577;{body}:mac={mac}\x1b\\"
    if len(seq.encode("utf-8")) > MAX_OSC_BYTES:
        return None
    return seq


def parse_ps_eww_env(raw: str) -> dict[str, str]:
    """Extract KEY=VAL pairs from macOS `ps eww -o command= -p <pid>` output."""
    env: dict[str, str] = {}
    text = raw.strip()
    if not text:
        return env
    # Split on spaces that precede a valid POSIX environment variable assignment.
    chunks = ENV_SPLIT_RE.split(text)
    for chunk in chunks[1:]:
        if "=" not in chunk:
            continue
        key, val = chunk.split("=", 1)
        env[key] = val.rstrip()
    return env


def read_process_env(pid: int) -> dict[str, str] | None:
    if sys.platform == "darwin":
        try:
            out = subprocess.check_output(
                ["/bin/ps", "eww", "-o", "command=", "-p", str(pid)],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=2.0,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        return parse_ps_eww_env(out)

    # Linux fallback via /proc/<pid>/environ
    try:
        with open(f"/proc/{pid}/environ", "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    env: dict[str, str] = {}
    for entry in raw.split(b"\x00"):
        if b"=" not in entry:
            continue
        k, v = entry.split(b"=", 1)
        try:
            env[k.decode("utf-8")] = v.decode("utf-8")
        except UnicodeDecodeError:
            continue
    return env


def read_process_tty(pid: int) -> str | None:
    if sys.platform == "darwin":
        try:
            out = subprocess.check_output(
                ["/bin/ps", "-o", "tty=", "-p", str(pid)],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=2.0,
            ).strip()
        except (OSError, subprocess.SubprocessError):
            return None
        if DARWIN_TTY_RE.match(out):
            return f"/dev/{out}"
        return None

    for fd in (0, 1, 2):
        try:
            target = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if LINUX_TTY_RE.match(target):
            return target
    return None


def read_process_start_epoch(pid: int) -> int | None:
    if sys.platform != "darwin":
        return None
    try:
        out = subprocess.check_output(
            ["/bin/ps", "-o", "lstart=", "-p", str(pid)],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2.0,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not out:
        return None
    # `ps -o lstart=` format: "Wed Dec 16 13:30:35 2026"
    try:
        dt = datetime.datetime.strptime(" ".join(out.split()), "%a %b %d %H:%M:%S %Y")
        return int(dt.timestamp())
    except ValueError:
        return None


def write_tty(tty_path: str, payload: str) -> bool:
    data = payload.encode("utf-8")
    fd = -1
    try:
        flags = os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK
        fd = os.open(tty_path, flags)
        written = os.write(fd, data)
        if written == len(data):
            return True
        try:
            os.write(fd, b"\x1b\\")
        except OSError:
            pass
        return False
    except OSError:
        return False
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def is_claude_process(fg_name: str, argv: list[str]) -> bool:
    if fg_name == "claude":
        return True
    if not argv:
        return False
    base0 = os.path.basename(argv[0])
    if base0 == "claude":
        return True
    if base0 in ("node", "bun") and len(argv) >= 2 and os.path.basename(argv[1]) == "claude":
        return True
    return False


def is_codex_process(fg_name: str, argv: list[str]) -> bool:
    if fg_name == "codex":
        return True
    if not argv:
        return False
    return os.path.basename(argv[0]) == "codex"


def is_agy_process(fg_name: str, argv: list[str]) -> bool:
    if fg_name == "agy":
        return True
    if not argv:
        return False
    return os.path.basename(argv[0]) == "agy"


def extract_claude_resume_from_argv(argv: list[str]) -> str | None:
    i = 1
    if argv and os.path.basename(argv[0]) in ("node", "bun") and len(argv) >= 2:
        i = 2
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if arg in ("--resume", "-r"):
            if i + 1 < len(argv) and is_valid_uuid(argv[i + 1]):
                return argv[i + 1].lower()
            i += 2
            continue
        if arg.startswith("--resume="):
            val = arg.split("=", 1)[1]
            if is_valid_uuid(val):
                return val.lower()
        i += 1
    return None


def build_claude_resume_argv(
    argv: list[str],
    session_id: str,
    claude_config_dir: str | None = None,
) -> list[str] | None:
    if not argv or not is_valid_uuid(session_id):
        return None
    base0 = os.path.basename(argv[0])
    if base0 in ("node", "bun") and len(argv) >= 2 and os.path.basename(argv[1]) == "claude":
        prefix = list(argv[:2])
        rest = argv[2:]
    else:
        cmd0 = argv[0] if (argv[0] == "claude" or (is_safe_abs_path(argv[0]) and base0 == "claude")) else "claude"
        prefix = [cmd0]
        rest = argv[1:]

    kept: list[str] = []
    i = 0
    while i < len(rest):
        arg = rest[i]
        if arg == "--":
            break
        if not arg.startswith("-"):
            # Positional prompt argument — do not replay as interactive resume.
            return None
        if re.match(r"^-[A-Za-z]{2,}$", arg):
            return None
        flag = arg.split("=", 1)[0]
        has_eq = "=" in arg

        if flag in CLAUDE_NON_INTERACTIVE_FLAGS:
            return None
        if flag in CLAUDE_DROP_BOOL_FLAGS:
            i += 1
            continue
        if flag in CLAUDE_DROP_VALUE_FLAGS:
            if not has_eq and i + 1 < len(rest) and not rest[i + 1].startswith("-"):
                i += 2
            else:
                i += 1
            continue
        if flag in CLAUDE_VALUE_FLAGS:
            if has_eq:
                kept.append(arg)
                i += 1
            else:
                if i + 1 >= len(rest):
                    return None
                val = rest[i + 1]
                # Keep settings/mcp-config only if not a nonexistent file path
                if flag in ("--settings", "--mcp-config") and val.startswith("/") and not os.path.exists(val):
                    i += 2
                    continue
                kept.extend([arg, val])
                i += 2
            continue
        # Preserve safe boolean flags
        kept.append(arg)
        i += 1

    result = [*prefix, *kept, "--resume", session_id.lower()]
    if claude_config_dir is not None:
        if not is_safe_abs_path(claude_config_dir):
            return None
        result = ["/usr/bin/env", f"CLAUDE_CONFIG_DIR={claude_config_dir}", *result]
    return result


def resolve_claude_session(
    pid: int,
    argv: list[str],
    claude_config_dir: str | None,
) -> tuple[str | None, str | None]:
    """Return `(session_id, fallback_cwd)` for a live Claude Code PID."""
    base_dir = claude_config_dir if is_safe_abs_path(claude_config_dir) else os.path.expanduser("~/.claude")
    assert base_dir is not None
    sess_file = os.path.join(base_dir, "sessions", f"{pid}.json")
    try:
        with open(sess_file, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            file_pid = data.get("pid")
            sid = data.get("sessionId")
            cwd = data.get("cwd") if is_safe_abs_path(data.get("cwd")) else None
            if (file_pid is None or file_pid == pid) and is_valid_uuid(sid):
                return sid.lower(), cwd
    except (OSError, ValueError):
        pass

    # Fallback when sessions/<pid>.json has not been written yet during startup.
    sid_from_argv = extract_claude_resume_from_argv(argv)
    if sid_from_argv:
        return sid_from_argv, None
    return None, None


def extract_codex_resume_from_argv(argv: list[str]) -> tuple[bool, str | None]:
    """Return `(is_interactive, explicit_resume_uuid)` for a Codex argv."""
    if not argv:
        return False, None
    i = 1
    in_resume = False
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if arg.startswith("-"):
            flag = arg.split("=", 1)[0]
            has_eq = "=" in arg
            if flag in CODEX_VALUE_FLAGS or flag in CODEX_DROP_VALUE_FLAGS:
                i += 1 if has_eq else 2
                continue
            i += 1
            continue
        if not in_resume:
            if arg == "resume":
                in_resume = True
                i += 1
                continue
            if arg in CODEX_NON_INTERACTIVE_SUBCMDS:
                return False, None
            # Positional initial prompt passed to `codex "<prompt>"` — still interactive TUI
            return True, None
        else:
            if is_valid_uuid(arg):
                return True, arg.lower()
            # Resume prompt or non-UUID target
            i += 1
    return True, None


def build_codex_resume_argv(
    argv: list[str],
    thread_id: str,
    codex_home: str | None = None,
) -> list[str] | None:
    if not argv or not is_valid_uuid(thread_id):
        return None
    kept: list[str] = []
    i = 1
    seen_subcmd = False
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if not arg.startswith("-"):
            if not seen_subcmd:
                seen_subcmd = True
                if arg == "resume":
                    i += 1
                    continue
                if arg in CODEX_NON_INTERACTIVE_SUBCMDS:
                    return None
            # Skip positional prompt / previous thread UUID
            i += 1
            continue
        flag = arg.split("=", 1)[0]
        has_eq = "=" in arg
        if flag in CODEX_DROP_VALUE_FLAGS:
            i += 1 if has_eq else 2
            continue
        if flag in CODEX_DROP_BOOL_FLAGS:
            i += 1
            continue
        if flag in CODEX_VALUE_FLAGS:
            if has_eq:
                kept.append(arg)
                i += 1
            else:
                if i + 1 >= len(argv):
                    return None
                kept.extend([arg, argv[i + 1]])
                i += 2
            continue
        if flag in CODEX_BOOL_FLAGS:
            kept.append(arg)
            i += 1
            continue
        # Unknown flag — stay safe and decline to guess resume argv.
        return None

    result = ["codex", "resume", *kept, thread_id.lower()]
    if codex_home is not None:
        if not is_safe_abs_path(codex_home):
            return None
        result = ["/usr/bin/env", f"CODEX_HOME={codex_home}", *result]
    return result


def find_codex_open_rollout_uuid(pid: int, codex_home: str) -> str | None:
    sessions_prefix = os.path.join(codex_home, "sessions") + os.sep
    try:
        out = subprocess.check_output(
            ["/usr/sbin/lsof", "-Fn", "-p", str(pid)],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2.0,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    uuids: set[str] = set()
    for line in out.splitlines():
        if not line.startswith("n"):
            continue
        path = line[1:]
        if not path.startswith(sessions_prefix):
            continue
        m = ROLLOUT_UUID_RE.search(os.path.basename(path))
        if m:
            uuids.add(m.group(1).lower())
    if len(uuids) == 1:
        return next(iter(uuids))
    return None


def match_codex_state_sqlite(
    codex_home: str,
    cwd: str,
    terminal_title: str | None,
    proc_start_epoch: int | None,
) -> str | None:
    """Resolve an unambiguous Codex thread ID from read-only `state_5.sqlite`."""
    db_path = os.path.join(codex_home, "state_5.sqlite")
    if not os.path.isfile(db_path):
        return None

    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return None

    try:
        rows = con.execute(
            "SELECT id, title, name, created_at, updated_at "
            "FROM threads WHERE archived = 0 AND cwd = ? "
            "ORDER BY updated_at DESC LIMIT 200",
            (cwd,),
        ).fetchall()
    except sqlite3.Error:
        return None
    finally:
        con.close()

    if not rows:
        return None

    # Tier 3a: Terminal title match ("<thread title/name> | <dirname>")
    if isinstance(terminal_title, str) and terminal_title.strip():
        clean_title = terminal_title.strip()
        if " | " in clean_title:
            clean_title = clean_title.rsplit(" | ", 1)[0].strip()
        if len(clean_title) >= 4 and clean_title.lower() not in ("codex", "zsh", "bash", "sh"):
            exact: list[str] = []
            for tid, title, name, _c, _u in rows:
                if not is_valid_uuid(tid):
                    continue
                if clean_title == (name or "").strip() or clean_title == (title or "").strip():
                    exact.append(tid.lower())
            if len(exact) == 1:
                return exact[0]

            stripped = clean_title
            truncated = False
            for suffix in ("...", "…"):
                if stripped.endswith(suffix):
                    stripped = stripped[: -len(suffix)].strip()
                    truncated = True
                    break
            if truncated and len(stripped) >= 8:
                pref: list[str] = []
                for tid, title, name, _c, _u in rows:
                    if not is_valid_uuid(tid):
                        continue
                    n_s = (name or "").strip()
                    t_s = (title or "").strip()
                    if n_s.startswith(stripped) or t_s.startswith(stripped):
                        pref.append(tid.lower())
                if len(pref) == 1:
                    return pref[0]

    # Tier 3b: Brand-new Codex process whose thread was created right at startup
    if proc_start_epoch is not None:
        window_matches = [
            tid.lower()
            for tid, _title, _name, created_at, _u in rows
            if is_valid_uuid(tid)
            and isinstance(created_at, (int, float))
            and (proc_start_epoch - 5) <= created_at <= (proc_start_epoch + 90)
        ]
        if len(window_matches) == 1:
            return window_matches[0]

    return None


def resolve_codex_session(
    pid: int,
    argv: list[str],
    cwd: str | None,
    terminal_title: str | None,
    codex_home: str | None,
) -> tuple[bool, str | None]:
    """Return `(is_interactive, thread_id)` for a live Codex PID."""
    is_interactive, explicit_id = extract_codex_resume_from_argv(argv)
    if not is_interactive:
        return False, None

    home_dir = codex_home if is_safe_abs_path(codex_home) else os.path.expanduser("~/.codex")
    assert home_dir is not None

    # Tier 2: live open rollout file (catches mid-session /resume too)
    open_id = find_codex_open_rollout_uuid(pid, home_dir)
    if open_id:
        return True, open_id

    # Tier 1: explicit `codex resume <uuid>` in argv
    if explicit_id:
        return True, explicit_id

    # Tier 3: unambiguous match in `state_5.sqlite` for shared app-server daemon
    if is_safe_abs_path(cwd):
        assert cwd is not None
        proc_start = read_process_start_epoch(pid)
        sqlite_id = match_codex_state_sqlite(home_dir, cwd, terminal_title, proc_start)
        if sqlite_id:
            return True, sqlite_id

    return True, None


def extract_agy_resume_from_argv(argv: list[str]) -> tuple[bool, str | None]:
    """Return `(is_interactive, explicit_conversation_uuid)` for an Antigravity (`agy`) argv."""
    if not argv:
        return False, None
    i = 1
    explicit_id: str | None = None
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if arg.startswith("-"):
            flag = arg.split("=", 1)[0]
            has_eq = "=" in arg
            if flag in AGY_NON_INTERACTIVE_FLAGS:
                return False, None
            if flag in ("--conversation", "-r", "--resume"):
                val = arg.split("=", 1)[1] if has_eq else (argv[i + 1] if i + 1 < len(argv) else "")
                if is_valid_uuid(val):
                    explicit_id = val.lower()
                i += 1 if has_eq else 2
                continue
            if flag in AGY_VALUE_FLAGS or flag in AGY_DROP_VALUE_FLAGS:
                i += 1 if has_eq else 2
                continue
            i += 1
            continue
        if i == 1 and arg in AGY_NON_INTERACTIVE_SUBCMDS:
            return False, None
        i += 1
    return True, explicit_id


def build_agy_resume_argv(argv: list[str], conversation_id: str) -> list[str] | None:
    if not argv or not is_valid_uuid(conversation_id):
        return None
    base0 = os.path.basename(argv[0])
    cmd0 = argv[0] if (argv[0] == "agy" or (is_safe_abs_path(argv[0]) and base0 == "agy")) else "agy"
    kept: list[str] = []
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            break
        if not arg.startswith("-"):
            if i == 1 and arg in AGY_NON_INTERACTIVE_SUBCMDS:
                return None
            # Positional initial prompt — skip so resume does not re-send it.
            i += 1
            continue
        flag = arg.split("=", 1)[0]
        has_eq = "=" in arg
        if flag in AGY_NON_INTERACTIVE_FLAGS:
            return None
        if flag in AGY_DROP_BOOL_FLAGS:
            i += 1
            continue
        if flag in AGY_DROP_VALUE_FLAGS:
            if not has_eq and i + 1 < len(argv) and not argv[i + 1].startswith("-"):
                i += 2
            else:
                i += 1
            continue
        if flag in AGY_VALUE_FLAGS:
            if has_eq:
                kept.append(arg)
                i += 1
            else:
                if i + 1 >= len(argv):
                    return None
                val = argv[i + 1]
                if flag == "--settings" and val.startswith("/") and not os.path.exists(val):
                    i += 2
                    continue
                kept.extend([arg, val])
                i += 2
            continue
        if flag in AGY_BOOL_FLAGS:
            kept.append(arg)
            i += 1
            continue
        # Unknown flag — drop safely rather than failing interactive resume.
        i += 1

    return [cmd0, *kept, "--conversation", conversation_id.lower()]


def find_agy_open_conversation_uuid(pid: int, agy_home: str) -> str | None:
    conv_prefix = os.path.join(agy_home, "conversations") + os.sep
    try:
        out = subprocess.check_output(
            ["/usr/sbin/lsof", "-Fn", "-p", str(pid)],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=2.0,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    uuids: set[str] = set()
    for line in out.splitlines():
        if not line.startswith("n"):
            continue
        path = line[1:]
        if not path.startswith(conv_prefix):
            continue
        m = AGY_CONV_DB_RE.match(os.path.basename(path))
        if m:
            uuids.add(m.group(1).lower())
    if len(uuids) == 1:
        return next(iter(uuids))
    return None


def _parse_iso_epoch(raw: Any) -> float | None:
    if isinstance(raw, (int, float)):
        return float(raw)
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        from datetime import datetime
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        if dt.year <= 1:
            return None
        return dt.timestamp()
    except ValueError:
        return None


def match_agy_summaries_sqlite(
    agy_home: str,
    cwd: str,
    status_msg: str | None = None,
    proc_start_epoch: int | None = None,
) -> str | None:
    """Resolve an unambiguous Antigravity conversation ID from read-only `conversation_summaries.db`."""
    db_path = os.path.join(agy_home, "conversation_summaries.db")
    if not os.path.isfile(db_path):
        return None
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.0)
    except sqlite3.Error:
        return None

    try:
        rows = con.execute(
            "SELECT conversation_id, title, status, workspace_uris, last_modified_time "
            "FROM conversation_summaries "
            "ORDER BY last_modified_time DESC LIMIT 100"
        ).fetchall()
    except sqlite3.Error:
        return None
    finally:
        con.close()

    norm_cwd = os.path.realpath(cwd).rstrip("/") or "/"
    matching: list[tuple[str, str, str, float | None]] = []
    for cid, title, status, uris_raw, last_mod in rows:
        if not is_valid_uuid(cid):
            continue
        try:
            uris = json.loads(uris_raw) if isinstance(uris_raw, str) else []
        except ValueError:
            uris = []
        hit = False
        for uri in uris:
            if not isinstance(uri, str) or not uri.startswith("file://"):
                continue
            p = uri[len("file://") :].rstrip("/") or "/"
            if p == norm_cwd or (p != "/" and os.path.realpath(p).rstrip("/") == norm_cwd):
                hit = True
                break
        if hit:
            matching.append((cid.lower(), str(title or "").strip(), str(status or ""), _parse_iso_epoch(last_mod)))

    if not matching:
        return None

    if isinstance(status_msg, str) and len(status_msg.strip()) >= 4:
        clean_msg = status_msg.strip()
        by_title = [cid for cid, title, _st, _lm in matching if title == clean_msg]
        if len(by_title) == 1:
            return by_title[0]

    running = [cid for cid, _title, st, _lm in matching if st == "CASCADE_RUN_STATUS_RUNNING"]
    if len(running) == 1:
        return running[0]

    if proc_start_epoch is not None:
        since_start = [
            cid for cid, _title, _st, lm in matching
            if lm is not None and lm >= (proc_start_epoch - 5)
        ]
        if len(since_start) == 1:
            return since_start[0]

    if len(matching) == 1:
        return matching[0][0]
    return None


def resolve_agy_session(
    pid: int,
    argv: list[str],
    cwd: str | None,
    status_msg: str | None,
) -> tuple[bool, str | None]:
    """Return `(is_interactive, conversation_id)` for a live Antigravity (`agy`) PID."""
    is_interactive, explicit_id = extract_agy_resume_from_argv(argv)
    if not is_interactive:
        return False, None

    agy_home = os.path.expanduser("~/.gemini/antigravity-cli")

    # Tier 1: live open conversation DB file (exact match, catches mid-session switches)
    open_id = find_agy_open_conversation_uuid(pid, agy_home)
    if open_id:
        return True, open_id

    # Tier 2: explicit `--conversation <uuid>` / `-r <uuid>` in argv
    if explicit_id:
        return True, explicit_id

    # Tier 3: unambiguous match in `conversation_summaries.db`
    if is_safe_abs_path(cwd):
        assert cwd is not None
        proc_start = read_process_start_epoch(pid)
        sqlite_id = match_agy_summaries_sqlite(agy_home, cwd, status_msg, proc_start)
        if sqlite_id:
            return True, sqlite_id

    return True, None


class HerdrCoreClient:
    def __init__(self, sock_path: str, timeout: float = 3.0) -> None:
        self.sock_path = sock_path
        self.timeout = timeout
        self._sock: socket.socket | None = None
        self._buf = b""
        self._next_id = 1

    def close(self) -> None:
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
            self._buf = b""

    def _connect(self) -> None:
        if self._sock is not None:
            return
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.sock_path)
        self._sock = s
        self._buf = b""

    def call(self, method: str, params: dict[str, Any]) -> Any:
        self._connect()
        assert self._sock is not None
        req_id = self._next_id
        self._next_id += 1
        payload = json.dumps(
            {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
        ) + "\n"
        try:
            self._sock.sendall(payload.encode("utf-8"))
            while True:
                while b"\n" not in self._buf:
                    chunk = self._sock.recv(65536)
                    if not chunk:
                        raise ConnectionError("herdr-core socket closed")
                    self._buf += chunk
                line, self._buf = self._buf.split(b"\n", 1)
                if not line.strip():
                    continue
                msg = json.loads(line.decode("utf-8"))
                if msg.get("id") != req_id:
                    continue
                if "error" in msg and msg["error"] is not None:
                    raise RuntimeError(f"herdr-core rpc error: {msg['error']}")
                return msg.get("result")
        except Exception:
            self.close()
            raise


class ResumeReporter:
    def __init__(self, sock_path: str, *, verbose: bool = False) -> None:
        self.client = HerdrCoreClient(sock_path)
        self.verbose = verbose
        self.reported: dict[str, dict[str, Any]] = {}
        self.generation: int | None = None
        self.last_error: str | None = None

    def _log(self, msg: str) -> None:
        if self.verbose:
            sys.stderr.write(f"[herdr-core-resume-reporter] {msg}\n")
            sys.stderr.flush()

    def _resolve_terminal(
        self, term: dict[str, Any]
    ) -> tuple[dict[str, str] | None, dict[str, Any] | str | None]:
        """Return `(env, resume_spec | 'unknown' | None)`."""
        fg = term.get("foreground") or {}
        fg_pid = fg.get("pid")
        fg_name = str(fg.get("name") or "")
        fg_argv = fg.get("argv") if isinstance(fg.get("argv"), list) else []
        fg_cwd = fg.get("cwd") if is_safe_abs_path(fg.get("cwd")) else None

        if not isinstance(fg_pid, int) or fg_pid <= 0:
            return None, None

        is_claude = is_claude_process(fg_name, fg_argv)
        is_codex = not is_claude and is_codex_process(fg_name, fg_argv)
        is_agy = not is_claude and not is_codex and is_agy_process(fg_name, fg_argv)
        if not is_claude and not is_codex and not is_agy:
            return None, None

        env = read_process_env(fg_pid)
        if env is None:
            return None, "unknown"

        if is_agy:
            st_obj = term.get("status")
            status_msg = st_obj.get("msg") if isinstance(st_obj, dict) else None
            is_interactive, conv_id = resolve_agy_session(
                fg_pid, fg_argv, fg_cwd, status_msg
            )
            if not is_interactive:
                return env, None
            if conv_id is None:
                return env, "unknown"
            resume_argv = build_agy_resume_argv(fg_argv, conv_id)
            if resume_argv is None or not is_safe_abs_path(fg_cwd):
                return env, "unknown"
            return env, {"key": f"agy:{conv_id}", "argv": resume_argv, "cwd": fg_cwd}

        if is_claude:
            cfg_dir = env.get("CLAUDE_CONFIG_DIR")
            sid, fallback_cwd = resolve_claude_session(fg_pid, fg_argv, cfg_dir)
            if sid is None:
                # Non-interactive (-p / --print) should not be treated as error
                if any(a.split("=", 1)[0] in CLAUDE_NON_INTERACTIVE_FLAGS for a in fg_argv[1:]):
                    return env, None
                return env, "unknown"
            resume_argv = build_claude_resume_argv(fg_argv, sid, cfg_dir)
            cwd = fg_cwd or fallback_cwd
            if resume_argv is None or not is_safe_abs_path(cwd):
                return env, "unknown"
            return env, {"key": f"claude:{sid}", "argv": resume_argv, "cwd": cwd}

        # Codex
        codex_home = env.get("CODEX_HOME")
        is_interactive, thread_id = resolve_codex_session(
            fg_pid, fg_argv, fg_cwd, term.get("title"), codex_home
        )
        if not is_interactive:
            return env, None
        if thread_id is None:
            return env, "unknown"
        resume_argv = build_codex_resume_argv(fg_argv, thread_id, codex_home)
        if resume_argv is None or not is_safe_abs_path(fg_cwd):
            return env, "unknown"
        return env, {"key": f"codex:{thread_id}", "argv": resume_argv, "cwd": fg_cwd}

    def _send(
        self,
        term: dict[str, Any],
        env: dict[str, str] | None,
        *,
        clear: bool = False,
        argv: list[str] | None = None,
        cwd: str | None = None,
    ) -> bool:
        if env is None:
            return False
        token = env.get("OSC7577_TOKEN")
        if not token or not TOKEN_RE.match(token):
            return False

        fg = term.get("foreground") or {}
        fg_pid = fg.get("pid")
        shell_pid = term.get("pid")
        if not isinstance(fg_pid, int) or not isinstance(shell_pid, int):
            return False

        fg_tty = read_process_tty(fg_pid)
        shell_tty = read_process_tty(shell_pid)
        if fg_tty is None or fg_tty != shell_tty:
            return False

        if not clear:
            # Re-verify foreground PID has not changed right before writing.
            try:
                fresh = self.client.call("terminal.get", {"terminal": term["address"]})
            except Exception:
                return False
            if (fresh or {}).get("foreground", {}).get("pid") != fg_pid:
                return False

        seq = format_osc7577(
            fg_pid,
            int(time.time()),
            token,
            argv=argv,
            cwd=cwd,
            clear=clear,
        )
        if seq is None:
            return False
        return write_tty(fg_tty, seq)

    def _report_one(
        self,
        term: dict[str, Any],
        env: dict[str, str] | None,
        resume: dict[str, Any] | str | None,
        counts: dict[str, int],
    ) -> str | None:
        if resume is None:
            return None
        addr = term["address"]
        fg_pid = term["foreground"]["pid"]
        prev = self.reported.get(addr)

        if resume == "unknown" or counts.get(resume["key"], 0) > 1:
            if not (prev and prev["pid"] == fg_pid and prev["key"] is None):
                if self._send(term, env, clear=True):
                    self.reported[addr] = {"pid": fg_pid, "key": None, "sent": "clear"}
                    self._log(f"{addr} pid={fg_pid}: cleared")
            return None

        assert isinstance(resume, dict)
        sig = json.dumps([resume["argv"], resume["cwd"]], ensure_ascii=False)
        if prev and prev["pid"] == fg_pid and prev["sent"] == sig:
            return None

        if any(a != addr and r["key"] == resume["key"] for a, r in self.reported.items()):
            return "held"

        if self._send(term, env, argv=resume["argv"], cwd=resume["cwd"]):
            self.reported[addr] = {"pid": fg_pid, "key": resume["key"], "sent": sig}
            self._log(f"{addr} pid={fg_pid}: reported {resume['key']} cwd={resume['cwd']}")
        return None

    def sweep(self) -> int:
        """Run one sweep pass. Returns number of terminals newly reported/cleared."""
        hello = self.client.call("hello", {"client": "herdr-core-resume-reporter", "version": "1"})
        gen = (hello or {}).get("generation")
        if self.generation is not None and gen != self.generation:
            self.reported.clear()
        self.generation = gen

        listing = self.client.call("terminal.list", {}) or {}
        terminals = listing.get("terminals") or []
        local_kept = [
            t
            for t in terminals
            if isinstance(t, dict)
            and "/" not in str(t.get("address") or "")
            and t.get("keep") is True
            and t.get("state") == "live"
            and isinstance(t.get("pid"), int)
            and isinstance((t.get("foreground") or {}).get("pid"), int)
            and t["foreground"]["pid"] > 0
        ]

        resolved: list[tuple[dict[str, Any], dict[str, str] | None, dict[str, Any] | str | None]] = []
        counts: dict[str, int] = {}
        for t in local_kept:
            env, res = self._resolve_terminal(t)
            resolved.append((t, env, res))
            if isinstance(res, dict):
                counts[res["key"]] = counts.get(res["key"], 0) + 1

        # Drop stale cache entries for terminals/PIDs that are no longer live.
        live_keys = {(t["address"], t["foreground"]["pid"]) for t in local_kept}
        for addr in list(self.reported.keys()):
            if (addr, self.reported[addr]["pid"]) not in live_keys:
                del self.reported[addr]

        # Clear ambiguous/duplicate terminals first, then report valid ones.
        def order_key(item: tuple[dict[str, Any], dict[str, str] | None, dict[str, Any] | str | None]) -> int:
            res = item[2]
            if res == "unknown" or (isinstance(res, dict) and counts.get(res["key"], 0) > 1):
                return 0
            return 1

        before = {k: v["sent"] for k, v in self.reported.items()}
        held: list[tuple[dict[str, Any], dict[str, str] | None, dict[str, Any] | str | None]] = []
        for item in sorted(resolved, key=order_key):
            if self._report_one(item[0], item[1], item[2], counts) == "held":
                held.append(item)
        for item in held:
            self._report_one(item[0], item[1], item[2], counts)

        after = {k: v["sent"] for k, v in self.reported.items()}
        return sum(1 for k, v in after.items() if before.get(k) != v)


def default_socket_path() -> str:
    state_dir = os.environ.get("HERDR_CORE_STATE_DIR") or os.path.expanduser(
        "~/.local/state/herdr-core"
    )
    return os.path.join(state_dir, "default", "default.sock")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(
        description="Emit OSC 7577 resume records for local herdr-core agent terminals."
    )
    parser.add_argument("--socket", default=default_socket_path(), help="herdr-core Unix socket path")
    parser.add_argument("--interval", type=float, default=5.0, help="sweep interval in seconds")
    parser.add_argument("--once", action="store_true", help="run a single sweep and exit")
    parser.add_argument("--verbose", action="store_true", help="log reports to stderr")
    args = parser.parse_args(argv)

    stop = False

    def handle_signal(_signum: int, _frame: Any) -> None:
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    reporter = ResumeReporter(args.socket, verbose=args.verbose)
    if args.once:
        try:
            reporter.sweep()
            return 0
        except Exception as exc:
            sys.stderr.write(f"[herdr-core-resume-reporter] {exc}\n")
            return 1
        finally:
            reporter.client.close()

    while not stop:
        try:
            reporter.sweep()
            reporter.last_error = None
        except Exception as exc:
            msg = str(exc)
            if msg != reporter.last_error:
                sys.stderr.write(f"[herdr-core-resume-reporter] {msg}\n")
                sys.stderr.flush()
                reporter.last_error = msg
            reporter.reported.clear()
            reporter.generation = None

        # Sleep in short slices so SIGTERM exits promptly.
        deadline = time.monotonic() + max(1.0, args.interval)
        while not stop and time.monotonic() < deadline:
            time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))

    reporter.client.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
