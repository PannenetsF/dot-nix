#!/usr/bin/env python3
"""Idempotently replace legacy herdr-projects AGENTS.md files with Herdr 2 hc-thread instructions.

Scans <projects_root>/*/PROJECT.md (skipping hidden/backup/skeleton/legacy folders),
parses name/goal/repos/instructions from PROJECT.md, and writes a clean AGENTS.md
(with CLAUDE.md -> AGENTS.md) when AGENTS.md is missing, was written by legacy
herdr-projects, or carries our managed marker. Custom hand-written AGENTS.md files
are left untouched.
"""
from __future__ import annotations

import os
import sys
import tempfile
import tomllib
from pathlib import Path

MANAGED_MARKER = "<!-- managed-by: hc-threads -->"
LEGACY_MARKER = "Written by herdr-projects;"
PLACEHOLDER_TEXT = "Standing instructions for this project."


def should_skip_dir(name: str) -> bool:
    if name.startswith(".") or name.startswith("_"):
        return True
    if name == "legacy" or ".skeleton" in name:
        return True
    return False


def parse_project_md(path: Path) -> tuple[dict, str]:
    text = path.read_text(encoding="utf-8")
    meta: dict = {}
    body = text
    if text.startswith("+++\n") or text.startswith("+++\r\n"):
        lines = text.splitlines(keepends=True)
        end_idx = None
        for idx in range(1, len(lines)):
            if lines[idx].strip() == "+++":
                end_idx = idx
                break
        if end_idx is not None:
            raw_toml = "".join(lines[1:end_idx])
            body = "".join(lines[end_idx + 1 :])
            try:
                meta = tomllib.loads(raw_toml)
            except Exception:
                meta = {}
    return meta, body


def has_custom_instructions(body: str) -> bool:
    cleaned = []
    for line in body.splitlines():
        s = line.strip()
        if not s or s.startswith("# Instructions"):
            continue
        if s.startswith("The settings above, between the `+++` lines"):
            continue
        if s == "popup or by asking the coordinator.":
            continue
        cleaned.append(s)
    joined = "\n".join(cleaned)
    if not joined:
        return False
    if PLACEHOLDER_TEXT in joined:
        return False
    return True


def render_agents_md(slug: str, meta: dict, custom_instructions: bool) -> str:
    name = str(meta.get("name") or slug).strip()
    goal = str(meta.get("goal") or "").strip()
    repos = []
    for entry in meta.get("repos") or []:
        if isinstance(entry, dict) and entry.get("path"):
            repos.append(str(entry["path"]))

    lines: list[str] = [
        MANAGED_MARKER,
        f"# {name}",
        "",
        f'This folder is the home of the Herdr 2 project "{name}" (`{slug}`).',
    ]
    if goal:
        lines.extend(["", f"**Goal:** {goal}"])

    lines.extend([
        "",
        "## Default Mode (Opt-In Delegation)",
        "",
        "Answer and work directly in the current session by default, including questions, lookups, access requests, coding, builds, and tests. Use normal tools and skills directly without running project registration or status commands as a prerequisite.",
        "",
        "Being in this folder, task complexity, or a generic request to fix something does not authorize spawning threads. Create child threads only when the user explicitly asks to delegate/parallelize work or within an already explicitly authorized workflow. Do not routinely propose threads for ordinary work.",
    ])

    lines.extend(["", "## Project Context", ""])
    if custom_instructions:
        lines.append("- **Standing instructions:** Read `PROJECT.md` in this folder before modifying repositories or making workflow/MR decisions — it holds this project's domain rules, workspace isolation policy, and review/MR gates.")
    else:
        lines.append("- **Project metadata:** `PROJECT.md` holds this project's settings and standing instructions.")
    lines.append("- **Local notes:** `MEMORY.md`, `memory/`, and `TASKS.md` (if present) hold historical/project notes; consult them when relevant rather than as a mandatory startup gate.")
    if repos:
        lines.append("- **Tracked repositories:**")
        for repo in repos:
            lines.append(f"  - `{repo}`")

    lines.extend([
        "",
        "## Thread Delegation (`hc-thread`, Herdr 2 Native)",
        "",
        "When the user explicitly asks to spawn threads or delegate isolated worktree tasks, load the `hc-threads` skill (`~/.claude/skills/hc-threads/SKILL.md`) and use `~/.local/bin/hc-thread` (zero-daemon, built on `herdr-core` / `hc`):",
        "",
        "```bash",
        f"hc-thread spawn --project {slug} --repo <repo-path> --branch <branch> \\",
        '  --agent claude --name <short-name> --prompt "<scoped task>"',
        "hc-thread wait                 # wake on next child done / blocked / error",
        "hc-thread ls                   # list active threads",
        "hc-thread read <addr> --lines 60",
        "hc-thread send <addr> \"<follow-up>\"",
        "hc-thread close <addr> --remove-worktree",
        "```",
        "",
        "- Spawned threads inherit `$HC_TERMINAL_ID` as parent and carry `hp_project` / `hp_role=thread` labels so they nest under this session in `herdr-app` and Ovis.",
        "- Worktrees live under `~/.herdr/worktrees/<repo>/<branch>`; never modify shared repo checkouts destructively (`git checkout`/`reset --hard`/`clean`) when isolating parallel work.",
        "- If this session itself is a worker thread running in a worktree or scoped task, execute the assigned brief directly and do not spawn further threads unless explicitly instructed.",
        "",
    ])
    return "\n".join(lines)


def write_atomic(path: Path, content: str) -> None:
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def converge_project(project_dir: Path) -> str:
    project_md = project_dir / "PROJECT.md"
    if not project_md.is_file():
        return "skip:no-project-md"

    agents_md = project_dir / "AGENTS.md"
    if agents_md.exists():
        try:
            existing = agents_md.read_text(encoding="utf-8")
        except OSError:
            return "skip:unreadable"
        if LEGACY_MARKER not in existing and MANAGED_MARKER not in existing:
            return "skip:custom"
    else:
        existing = None

    meta, body = parse_project_md(project_md)
    rendered = render_agents_md(project_dir.name, meta, has_custom_instructions(body))
    changed = existing != rendered
    if changed:
        write_atomic(agents_md, rendered)

    claude_md = project_dir / "CLAUDE.md"
    if claude_md.is_symlink():
        if os.readlink(claude_md) != "AGENTS.md":
            claude_md.unlink()
            os.symlink("AGENTS.md", claude_md)
            changed = True
    elif not claude_md.exists():
        os.symlink("AGENTS.md", claude_md)
        changed = True

    return "updated" if changed else "unchanged"


def main() -> int:
    root = Path(os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/.herdr-projects"))
    if not root.is_dir():
        return 0

    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if not entry.is_dir() or entry.is_symlink() or should_skip_dir(entry.name):
            continue
        status = converge_project(entry)
        if status == "updated":
            print(f"hc-threads: updated {entry / 'AGENTS.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
