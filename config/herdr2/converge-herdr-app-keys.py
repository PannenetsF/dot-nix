#!/usr/bin/env python3
"""Idempotently configure Herdr 2 (herdr-app) keys.json bindings.

Converges:
- `global`: session picker (`cmd-p`), Roadboard overlay (`cmd-shift-r`), Herdr 1-compatible pane focus/split/zoom and tab create/switch/rename shortcuts
  (both direct `ctrl-alt-*` chords and `ctrl-b` prefix sequences) while leaving
  built-in macOS shortcuts (`cmd-*`, `f2`) and any user overrides intact.
- `terminal`: `ctrl-b ctrl-b` passthrough (`send:\\u0002`) so literal Ctrl-B
  remains reachable inside shells/editors.
- `layout:coord-dash`: confirmed `cmd-w` close.
"""
import json
import os
import sys
import tempfile

MANAGED_SECTIONS = (
    (
        "global",
        (
            ("cmd-p", "mod.open:my-picker", (None, "", "mod.open:picker")),
            ("cmd-shift-r", "mod.open:roadboard", (None, "", "my-sheet-side.roadboard")),
            # Pane focus movement (Herdr 1 / nvim h/j/k/l)
            ("ctrl-alt-h", "pane.go:left", (None, "", "pane.go:left")),
            ("ctrl-b h", "pane.go:left", (None, "", "pane.go:left")),
            ("ctrl-alt-j", "pane.go:down", (None, "", "pane.go:down")),
            ("ctrl-b j", "pane.go:down", (None, "", "pane.go:down")),
            ("ctrl-alt-k", "pane.go:up", (None, "", "pane.go:up")),
            ("ctrl-b k", "pane.go:up", (None, "", "pane.go:up")),
            ("ctrl-alt-l", "pane.go:right", (None, "", "pane.go:right")),
            ("ctrl-b l", "pane.go:right", (None, "", "pane.go:right")),
            # Split pane (vertical = right / :vsplit, horizontal = down / :split)
            ("ctrl-alt-v", "pane.split:right", (None, "", "pane.split:right")),
            ("ctrl-b v", "pane.split:right", (None, "", "pane.split:right")),
            ("ctrl-alt-s", "pane.split:down", (None, "", "pane.split:down")),
            ("ctrl-b s", "pane.split:down", (None, "", "pane.split:down")),
            # Zoom / fullscreen active pane
            ("ctrl-alt-z", "pane.zoom", (None, "", "pane.zoom")),
            ("ctrl-b z", "pane.zoom", (None, "", "pane.zoom")),
            # Create tab
            ("ctrl-alt-c", "tab.new", (None, "", "tab.new")),
            ("ctrl-b c", "tab.new", (None, "", "tab.new")),
            # Next / previous tab
            ("ctrl-alt-]", "tab.next", (None, "", "tab.next")),
            ("ctrl-b n", "tab.next", (None, "", "tab.next")),
            ("ctrl-alt-[", "tab.prev", (None, "", "tab.prev")),
            ("ctrl-b b", "tab.prev", (None, "", "tab.prev")),
            ("ctrl-b p", "tab.prev", (None, "", "tab.prev")),
            # Rename tab
            ("ctrl-alt-t", "tab.rename", (None, "", "tab.rename")),
            ("ctrl-b shift-t", "tab.rename", (None, "", "tab.rename")),
        ),
    ),
    (
        "terminal",
        (
            # Send literal Ctrl-B when prefix is pressed twice
            ("ctrl-b ctrl-b", "send:\u0002", (None, "", "send:\u0002")),
        ),
    ),
    (
        "layout:coord-dash",
        (
            ("cmd-w", "my-sheet-tabs.close", (None, "", "tab.close", "my-sheet-tabs.close")),
        ),
    ),
    (
        "layout:coord-dash-chat",
        (
            ("cmd-w", "coord-chat-tabs.close", (None, "", "tab.close", "coord-chat-tabs.close")),
        ),
    ),
)


def main() -> int:
    if len(sys.argv) not in (2, 3):
        print(f"usage: {sys.argv[0]} <keys.json> [baseline_keys.json]", file=sys.stderr)
        return 2

    keys_path = sys.argv[1]
    baseline_path = sys.argv[2] if len(sys.argv) == 3 else None
    existed = os.path.exists(keys_path)
    data = {}
    if existed:
        try:
            with open(keys_path, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}

    changed = not existed

    if baseline_path and os.path.exists(baseline_path):
        with open(baseline_path, "r", encoding="utf-8") as fh:
            baseline = json.load(fh)
        if isinstance(baseline, dict):
            for section_name, entries in baseline.items():
                if not isinstance(entries, dict):
                    continue
                section = data.get(section_name)
                if not isinstance(section, dict):
                    section = {}
                    data[section_name] = section
                    changed = True
                for key, target in entries.items():
                    if key not in section or section.get(key) in (None, ""):
                        section[key] = target
                        changed = True
    dashboard = data.get("layout:coord-dash")
    if isinstance(dashboard, dict) and dashboard.get("cmd-shift-r") == "my-sheet-side.roadboard":
        del dashboard["cmd-shift-r"]
        changed = True

    for section_name, bindings in MANAGED_SECTIONS:
        section = data.get(section_name)
        if not isinstance(section, dict):
            section = {}
            data[section_name] = section

        for key, target, replaceable in bindings:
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
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, keys_path)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
