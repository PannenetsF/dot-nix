#!/usr/bin/env python3
"""Converge ~/.config/herdr/config.toml toward the declarative template plus
plugin-owned fence blocks.

The repo template (config/herdr/config.toml) is the single source of truth for
the BASE config, but it is deliberately writable at runtime: `radar configure`
writes three `# >>> herdr-radar ... block` fences (tab-bar / theme / sidebar),
`projects configure` merges its own entries into those fences, and the theme
auto-switch plus the settings UI rewrite keys in place. So the file can NOT be
a read-only Nix store symlink the way kitty's config is.

Two real drift modes break that model and silently drop the project group rows
from the Agents panel:

1. `radar configure` is invoked with `|| true` during activation, so a transient
   failure leaves NO sidebar fence. `projects configure`, finding no fence to
   merge into, appends BARE [ui.sidebar.agents] / [ui.sidebar.spaces] tables.
   TOML allows a table only once, so the NEXT `radar configure` refuses to write
   its fenced block ("already in your config.toml") and the panel stays Herdr's
   own — flat, no per-project grouping.
2. A hand-written top-level `tab_bar_right` outside the radar tab-bar fence
   makes `radar configure` refuse to touch the tab bar ("already set by hand").

`sanitize` removes exactly those bare sidebar tables and unfenced tab_bar_right
assignments, preserving every fence verbatim, so the fence can always be
rebuilt. `check` asserts the converged file actually renders project groups
(sidebar fence present AND its rows reference $group/$group_stale).
"""

import re
import sys

# Bare tables that herdr-projects configure appends when no radar fence exists.
# They must live INSIDE the radar sidebar fence, never at top level.
BARE_TABLES = {
    "ui.sidebar.agents",
    "ui.sidebar.agents.rows_by_agent",
    "ui.sidebar.spaces",
}

FENCE_OPEN = re.compile(r"#\s*>>>\s*(.+?)\s*$")
FENCE_CLOSE = re.compile(r"#\s*<<<\s*(.+?)\s*$")
TABLE = re.compile(r"\[\s*([^\]]+?)\s*\]\s*$")
TAB_BAR = re.compile(r"tab_bar_right(?:_separator)?\s*=")


def sanitize(text):
    """Return (new_text, removed_bare_tables, removed_tab_bar_lines)."""
    lines = text.splitlines(keepends=True)
    out = []
    i = 0
    n = len(lines)
    fence = None  # fence name while inside a `# >>> ... # <<<` region
    bare = 0
    tabbar = 0
    while i < n:
        line = lines[i]
        stripped = line.strip()
        m_open = FENCE_OPEN.match(stripped)
        if m_open:
            fence = m_open.group(1)
            out.append(line)
            i += 1
            continue
        if FENCE_CLOSE.match(stripped):
            fence = None
            out.append(line)
            i += 1
            continue
        if fence is None:
            m_table = TABLE.match(stripped)
            if m_table and m_table.group(1) in BARE_TABLES:
                # Drop the bare table header and its body: in TOML a table's
                # body runs until the next `[table]` header (or a fence/EOF).
                bare += 1
                i += 1
                while i < n:
                    s = lines[i].strip()
                    if s.startswith("[") or FENCE_OPEN.match(s) or FENCE_CLOSE.match(s):
                        break
                    i += 1
                continue
            if TAB_BAR.match(stripped):
                # Drop an unfenced tab_bar_right / tab_bar_right_separator,
                # consuming a possibly multi-line array until brackets balance.
                depth = 0
                while i < n:
                    depth += lines[i].count("[") - lines[i].count("]")
                    i += 1
                    tabbar += 1
                    if depth <= 0:
                        break
                continue
        out.append(line)
        i += 1
    return "".join(out), bare, tabbar


def _sidebar_fence(text):
    """Return the body of the herdr-radar sidebar fence, or '' if absent."""
    m = re.search(
        r"#\s*>>>\s*herdr-radar sidebar block(.*?)#\s*<<<\s*herdr-radar sidebar block",
        text,
        re.S,
    )
    return m.group(1) if m else ""


def has_group_rows(text):
    """True when the sidebar fence exists AND its rows carry $group/$group_stale."""
    body = _sidebar_fence(text)
    return bool(body) and ('"$group"' in body or '"$group_stale"' in body)


def main(argv):
    if len(argv) != 3 or argv[1] not in ("sanitize", "check"):
        print("usage: converge-config.py {sanitize|check} PATH", file=sys.stderr)
        return 2
    action, path = argv[1], argv[2]
    text = open(path, encoding="utf-8").read()
    if action == "sanitize":
        new, bare, tabbar = sanitize(text)
        if new != text:
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(new)
        print(f"removed {bare} bare sidebar table(s), {tabbar} unfenced tab_bar line(s)")
        return 0
    # check
    if has_group_rows(text):
        print("ok: project group rows present")
        return 0
    print("missing: no herdr-radar sidebar fence with $group/$group_stale rows", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
