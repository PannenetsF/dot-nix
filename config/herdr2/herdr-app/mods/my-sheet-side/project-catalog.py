#!/usr/bin/env python3
"""Read local project names and repository paths for the Herdr sidebar."""

import json
import os
import re
from pathlib import Path


FIELD = re.compile(r'^(name|path)\s*=\s*("(?:[^"\\]|\\.)*")', re.M)


def load_catalog(root):
    catalog = []
    for project in sorted(root.glob("*/PROJECT.md")):
        home = project.parent
        if home.name.startswith("."):
            continue
        try:
            text = project.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        name = None
        repos = []
        for key, raw in FIELD.findall(text):
            try:
                value = json.loads(raw)
            except ValueError:
                continue
            if key == "name" and not name:
                name = value
            elif key == "path" and value:
                repos.append(value)
        catalog.append({
            "slug": home.name,
            "name": name or home.name,
            "home": str(home),
            "repos": repos,
        })
    return catalog


if __name__ == "__main__":
    root = os.environ.get("HERDR_PROJECTS_ROOT") or "~/.herdr-projects"
    print(json.dumps(load_catalog(Path(root).expanduser()), ensure_ascii=False))
