#!/usr/bin/env python3
"""Idempotently default herdr-app's active layout to `coord-dash` in shared.json.

Only updates `layout` when shared.json does not yet exist, omits `layout`, or
points at the shipped default `"main"` / legacy `"my-main"`. All other keys
(space colors, sidebar width, cached agent lists) and any custom layout
selection are preserved.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from typing import Any


def converge(shared_path: str, target_layout: str = "coord-dash") -> bool:
    data: dict[str, Any] = {}
    if os.path.exists(shared_path):
        try:
            with open(shared_path, encoding="utf-8") as fh:
                loaded = json.load(fh)
            if not isinstance(loaded, dict):
                return False
            data = loaded
        except (OSError, ValueError):
            return False

    current = data.get("layout")
    if current not in (None, "", "main", "my-main"):
        return False
    if current == target_layout:
        return False

    data["layout"] = target_layout
    parent = os.path.dirname(shared_path) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".shared.json.", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp_path, shared_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    return True


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3):
        sys.stderr.write(f"usage: {argv[0]} <shared.json> [layout]\n")
        return 2
    target = argv[2] if len(argv) == 3 else "coord-dash"
    converge(argv[1], target)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
