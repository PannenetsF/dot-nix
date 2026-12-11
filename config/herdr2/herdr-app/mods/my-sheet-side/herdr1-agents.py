#!/usr/bin/env python3
"""Fetch visible Herdr 1 (herdr-tui) agents + local project catalog.

Matches sidebar-policy.cjs:
  - Filters to tokens.dn_session == "manual"
  - Parses project slug & coordinator rank from tokens.dn_group
    (machine-<hex>-<slug>!<rank>!<pane_id>)
  - Sorts by tokens.dn_group (projects first, coordinators before sessions,
    ungrouped zz-manual-* sessions at the bottom)
  - Exports local ~/.herdr-projects catalog so native hc agents classify into
    the exact same project groups.
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
from typing import Any


_SCALAR_RE_CACHE: dict[str, re.Pattern[str]] = {}
_REPO_PATH_RE = re.compile(r'^path\s*=\s*("(?:[^"\\]|\\.)*")', re.M)
_DN_GROUP_RE = re.compile(r"^machine-[0-9a-f]+-(.+)!(\d+)!(.+)$")
_CLEAN_RE = re.compile(r"^[\s​‌‍﻿✳⏳✋🤖●○•·▸▹►]+")


def read_scalar(text: str, key: str) -> str:
    pat = _SCALAR_RE_CACHE.get(key)
    if pat is None:
        pat = re.compile(rf'^{re.escape(key)}\s*=\s*("(?:[^"\\]|\\.)*")', re.M)
        _SCALAR_RE_CACHE[key] = pat
    m = pat.search(text)
    if not m:
        return ""
    try:
        val = json.loads(m.group(1))
        return val if isinstance(val, str) else ""
    except Exception:
        return ""


def load_catalog() -> list[dict[str, Any]]:
    root = os.environ.get("HERDR_PROJECTS_ROOT") or os.path.expanduser("~/.herdr-projects")
    catalog: list[dict[str, Any]] = []
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError:
        return catalog
    for entry in entries:
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        proj_md = os.path.join(entry.path, "PROJECT.md")
        try:
            text = open(proj_md, encoding="utf-8").read()
        except OSError:
            continue
        name = read_scalar(text, "name") or entry.name
        repos: list[str] = []
        for m in _REPO_PATH_RE.finditer(text):
            try:
                p = json.loads(m.group(1))
                if isinstance(p, str) and p:
                    repos.append(p)
            except Exception:
                pass
        catalog.append({
            "slug": entry.name,
            "name": name,
            "home": entry.path,
            "repos": repos,
        })
    return catalog


def find_herdr() -> str | None:
    user = os.environ.get("USER") or ""
    candidates = [
        os.path.expanduser("~/.local/bin/herdr"),
        f"/etc/profiles/per-user/{user}/bin/herdr" if user else "",
        "/opt/homebrew/bin/herdr",
        shutil.which("herdr") or "",
    ]
    for path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def list_enabled_machines(herdr: str) -> list[str]:
    try:
        proc = subprocess.run(
            [herdr, "machine", "list"],
            capture_output=True,
            text=True,
            timeout=2.5,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    machines: list[str] = []
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 5 and parts[4].strip() == "enabled":
            label = parts[1].strip()
            if label:
                machines.append(label)
    return machines


def short_machine_tag(machine: str | None) -> str:
    if not machine:
        return ""
    return machine.split("-", 1)[0] or machine


def normalize_status(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if s in ("waiting", "attention", "needs_attention", "needs_you", "permission", "blocked", "error", "failed"):
        return "blocked"
    if s in ("working", "running", "busy", "thinking", "streaming", "active"):
        return "working"
    if s in ("done", "completed", "finished"):
        return "done"
    return "idle"


def clean_title(raw: str | None) -> str:
    s = (raw or "").replace("​", "").strip()
    s = _CLEAN_RE.sub("", s).strip()
    return s


def pretty_slug(slug: str, name_map: dict[str, str]) -> str:
    if slug in name_map:
        return name_map[slug]
    if slug.startswith("zz-manual"):
        return "Sessions"
    return " ".join(w.capitalize() for w in slug.replace("_", "-").split("-") if w) or slug


def fetch_machine(
    herdr: str,
    machine: str | None,
    name_map: dict[str, str],
) -> list[dict[str, Any]]:
    cmd = [herdr]
    if machine:
        cmd.extend(["--machine", machine])
    cmd.extend(["agent", "list"])
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=4.0)
    except Exception:
        return []
    if proc.returncode != 0 or not proc.stdout.strip():
        return []
    try:
        payload = json.loads(proc.stdout)
    except Exception:
        return []
    agents = payload.get("result", {}).get("agents") or []
    if not isinstance(agents, list):
        return []

    has_policy = any(isinstance(a.get("tokens"), dict) and "dn_session" in a["tokens"] for a in agents)
    visible = [
        a for a in agents
        if not has_policy or (a.get("tokens") or {}).get("dn_session") == "manual"
    ]
    visible.sort(key=lambda a: (
        (a.get("tokens") or {}).get("dn_group") or "",
        a.get("pane_id") or "",
    ))

    mtag = short_machine_tag(machine)
    out: list[dict[str, Any]] = []
    for a in visible:
        tokens = a.get("tokens") or {}
        pane_id = a.get("pane_id") or ""
        if not pane_id:
            continue

        dn_group = tokens.get("dn_group") or ""
        slug = tokens.get("hp_project") or ""
        rank = 0 if tokens.get("hp_role") == "coordinator" else 1
        m = _DN_GROUP_RE.match(dn_group)
        if m:
            slug = m.group(1)
            try:
                rank = int(m.group(2))
            except ValueError:
                pass
        if not slug:
            slug = f"zz-manual-{a.get('workspace_id') or pane_id}"
        is_manual = slug.startswith("zz-manual")
        group_slug = "zz-sessions" if is_manual else slug
        group_name = "Sessions" if is_manual else pretty_slug(slug, name_map)

        title = (
            clean_title(a.get("display_agent"))
            or clean_title(a.get("terminal_title_stripped"))
            or clean_title(a.get("terminal_title"))
            or clean_title(a.get("name"))
            or pane_id
        )
        out.append({
            "key": f"{machine or 'local'}:{pane_id}",
            "machine": machine,
            "machine_label": machine or "Mac",
            "machine_tag": mtag,
            "pane_id": pane_id,
            "agent": (a.get("agent") or "agent").lower(),
            "status": normalize_status(a.get("agent_status")),
            "project_slug": group_slug,
            "project_name": group_name,
            "is_manual": is_manual,
            "rank": rank,
            "role": "coordinator" if rank == 0 else (tokens.get("hp_role") or "session"),
            "title": title,
            "sub": tokens.get("hp_sub") or None,
            "cwd": a.get("foreground_cwd") or a.get("cwd") or "",
            "dn_group": dn_group,
        })
    return out


def main() -> int:
    catalog = load_catalog()
    name_map = {p["slug"]: p["name"] for p in catalog}
    herdr = find_herdr()
    ordered: list[dict[str, Any]] = []
    if herdr:
        targets: list[str | None] = [None] + list_enabled_machines(herdr)
        results: dict[str | None, list[dict[str, Any]]] = {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(targets))) as pool:
            futs = {pool.submit(fetch_machine, herdr, m, name_map): m for m in targets}
            for fut in concurrent.futures.as_completed(futs):
                m = futs[fut]
                try:
                    results[m] = fut.result()
                except Exception:
                    results[m] = []
        for m in targets:
            ordered.extend(results.get(m, []))
    print(json.dumps({"catalog": catalog, "agents": ordered}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
