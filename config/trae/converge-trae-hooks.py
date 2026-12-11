#!/usr/bin/env python3
"""Idempotently register the herdr-core OSC 7501 status hook in ~/.trae/hooks.json.

Preserves all existing hook groups and entries verbatim, appending our
herdr-core-status.sh invocation only for events that do not already reference it.
"""

from __future__ import annotations

import json
import os
import shlex
import sys
import tempfile
from typing import Any


EVENTS: list[tuple[str, str, str | None]] = [
    ("SessionStart", "session", None),
    ("UserPromptSubmit", "working", None),
    ("PreToolUse", "working", "*"),
    ("PostToolUse", "working", "*"),
    ("Notification", "notification", None),
    ("Stop", "done", None),
]


def has_herdr_core_hook(groups: list[Any]) -> bool:
    for group in groups:
        if not isinstance(group, dict):
            continue
        for item in group.get("hooks") or []:
            if isinstance(item, dict) and "herdr-core-status.sh" in str(item.get("command") or ""):
                return True
    return False


def converge(hooks_path: str, script_path: str) -> bool:
    data: dict[str, Any] = {"version": 1, "hooks": {}}
    if os.path.exists(hooks_path):
        try:
            with open(hooks_path, encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            # Refuse to overwrite a malformed user config file.
            return False

    if not isinstance(data.get("hooks"), dict):
        data["hooks"] = {}
    if "version" not in data:
        data["version"] = 1

    hooks = data["hooks"]
    changed = False
    quoted_script = shlex.quote(script_path)

    for event, arg, matcher in EVENTS:
        groups = hooks.get(event)
        if not isinstance(groups, list):
            groups = []
            hooks[event] = groups
            changed = True
        if has_herdr_core_hook(groups):
            continue
        entry: dict[str, Any] = {
            "hooks": [
                {
                    "type": "command",
                    "command": f"sh {quoted_script} {arg}",
                    "timeout": 3,
                }
            ]
        }
        if matcher is not None:
            entry["matcher"] = matcher
        groups.append(entry)
        changed = True

    if not changed and os.path.exists(hooks_path):
        return False

    parent = os.path.dirname(hooks_path) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".hooks.json.", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
            fh.write("\n")
        os.replace(tmp_path, hooks_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    return True


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        sys.stderr.write(f"usage: {argv[0]} <hooks.json> <herdr-core-status.sh>\n")
        return 2
    converge(argv[1], argv[2])
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
