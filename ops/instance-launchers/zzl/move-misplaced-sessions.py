#!/usr/bin/env python3
"""Move stored session folders under the directory their header cwd names.

The persistence layer derives a session's directory from the header cwd and
refuses a log whose location disagrees with its header. Rewriting a header
without moving the file therefore makes the whole registry read fail, so this
tool re-homes such sessions to the directory the header implies.

Usage:
    move-misplaced-sessions.py [--home DSH_HOME] [--apply]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path


def slug_for(cwd: str) -> str:
    """Return the persistence directory name a session path maps to."""
    return "--" + cwd.strip("/").replace("/", "-")[:251] + "--"


def read_header(folder: Path) -> dict | None:
    """Read the header line that opens a stored session frame."""
    try:
        import compression.zstd as zstd
    except ImportError:
        return None
    for name in ("session.v4.jsonl.zstd", "session.v4.jsonl.zstd.bak-rename"):
        candidate = folder / name
        if not candidate.is_file():
            continue
        try:
            with zstd.ZstdFile(candidate, "rb") as handle:
                return json.loads(handle.readline())
        except Exception:
            continue
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=os.environ.get("DSH_HOME", "~/dsh/zzl/harness"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    sessions = Path(args.home) / "sessions"
    moved = conflicts = unreadable = 0
    for folder in sorted(sessions.glob("*/session-*")):
        if not folder.is_dir():
            continue
        header = read_header(folder)
        if header is None or not isinstance(header.get("cwd"), str):
            unreadable += 1
            continue
        target_dir = sessions / slug_for(header["cwd"])
        if target_dir == folder.parent:
            continue
        destination = target_dir / folder.name
        if destination.exists():
            print(f"conflict {folder.name}: already stored under {target_dir.name}")
            conflicts += 1
            continue
        print(f"move {folder.name}: {folder.parent.name} -> {target_dir.name}")
        moved += 1
        if args.apply:
            target_dir.mkdir(parents=True, exist_ok=True)
            shutil.move(str(folder), str(destination))
    print(f"{'moved' if args.apply else 'would move'} {moved}, conflicts {conflicts}, unreadable {unreadable}")
    return 0 if conflicts == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
