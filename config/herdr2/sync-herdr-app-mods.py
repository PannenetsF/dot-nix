#!/usr/bin/env python3
"""Materialize managed Herdr 2 mod trees as regular files inside ~/.config/herdr-app/mods.

herdr-app enforces a module-root containment check (`realpath` of imported
`./*.js` modules must remain inside `~/.config/herdr-app/mods/<mod>`). Symlinks
into `/nix/store/...` created by Home Manager's `home.file` fail that check,
so mods must be synced as real regular files while preserving Herdr-generated
files such as `gpui-kit.d.ts` and `jsconfig.json`.
"""

from __future__ import annotations

import os
import stat
import sys
import tempfile
from pathlib import Path


def desired_mode(src: Path) -> int:
    st_mode = src.stat().st_mode
    return 0o755 if (st_mode & stat.S_IXUSR) else 0o644


def sync_file(src: Path, dst: Path) -> None:
    data = src.read_bytes()
    mode = desired_mode(src)

    dst.parent.mkdir(parents=True, exist_ok=True)

    if not dst.is_symlink() and dst.is_file():
        try:
            if dst.read_bytes() == data:
                if stat.S_IMODE(dst.stat().st_mode) != mode:
                    os.chmod(dst, mode)
                return
        except OSError:
            pass

    fd, tmp_name = tempfile.mkstemp(prefix=f".{dst.name}.", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, dst)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def sync_tree(src_root: Path, dst_root: Path) -> None:
    if not src_root.is_dir():
        raise SystemExit(f"source mods directory does not exist: {src_root}")

    dst_root.mkdir(parents=True, exist_ok=True)

    for dirpath, dirnames, filenames in os.walk(src_root):
        dirnames[:] = sorted(d for d in dirnames if d != "__pycache__")
        rel_dir = Path(dirpath).relative_to(src_root)
        target_dir = dst_root / rel_dir

        if target_dir.is_symlink():
            target_dir.unlink()
        target_dir.mkdir(parents=True, exist_ok=True)

        for name in sorted(filenames):
            if name.endswith(".pyc") or name == ".DS_Store":
                continue
            sync_file(Path(dirpath) / name, target_dir / name)


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        raise SystemExit("usage: sync-herdr-app-mods.py <src_mods_dir> <dst_mods_dir>")
    sync_tree(Path(argv[1]), Path(argv[2]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
