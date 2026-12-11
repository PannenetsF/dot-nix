#!/usr/bin/env python3
"""Idempotently configure layout:coord-dash keybindings in herdr-app keys.json."""
import json
import os
import sys
import tempfile

MANAGED_BINDINGS = (
    ("cmd-w", "my-sheet-tabs.close", (None, "", "tab.close", "my-sheet-tabs.close")),
    ("cmd-shift-r", "my-sheet-side.roadboard", (None, "", "my-sheet-side.roadboard")),
)


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} <keys.json>", file=sys.stderr)
        return 2

    keys_path = sys.argv[1]
    data = {}
    if os.path.exists(keys_path):
        try:
            with open(keys_path, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}

    section_name = "layout:coord-dash"
    section = data.get(section_name)
    changed = False
    if not isinstance(section, dict):
        section = {}
        data[section_name] = section

    for key, target, replaceable in MANAGED_BINDINGS:
        current = section.get(key)
        if current in replaceable and current != target:
            section[key] = target
            changed = True

    if not changed:
        return 0

    parent = os.path.dirname(keys_path) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".keys.json.", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp_path, keys_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
