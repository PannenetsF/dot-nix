#!/usr/bin/env python3
"""Idempotently configure layout:coord-dash Cmd+W tab-close confirmation in herdr-app keys.json."""
import json
import os
import sys
import tempfile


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
    if not isinstance(section, dict):
        section = {}
        data[section_name] = section

    current = section.get("cmd-w")
    if current not in (None, "", "tab.close", "my-sheet-tabs.close"):
        return 0
    if current == "my-sheet-tabs.close":
        return 0

    section["cmd-w"] = "my-sheet-tabs.close"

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
