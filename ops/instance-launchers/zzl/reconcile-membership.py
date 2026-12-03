#!/usr/bin/env python3
"""Attach every stored session to the registered workspace its header names.

A registry edit that removes a workspace row drops its sessions from membership,
so those sessions exist on disk but appear in no workspace. This tool reads each
stored header, finds the workspace record whose path equals the header cwd, and
makes that record the session's only account. Records stay newest-first, which is
the order the workspace feed and the sidebar render.

Usage:
    reconcile-membership.py [--home DSH_HOME] [--apply]
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path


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

    harness = Path(args.home)
    state_path = harness / "storages" / "workspace.json"
    data = json.loads(state_path.read_text())
    table = data["tables"]["workspaces"]
    by_path = {os.path.realpath(record["path"]): wid for wid, record in table.items()}

    archived = set(data["global"].get("archivedSessionIds") or [])
    created_at: dict[str, int] = {}
    attached = released = skipped = 0
    for folder in sorted((harness / "sessions").glob("*/session-*")):
        if not folder.is_dir():
            continue
        header = read_header(folder)
        if header is None or not isinstance(header.get("cwd"), str):
            continue
        session_id = folder.name
        created_at[session_id] = int(header.get("createdAt") or 0)
        # Archived sessions and delegated child sessions stay out of the sidebar,
        # so membership is only restored for a Session the user can open directly.
        if session_id in archived or int(header.get("delegationDepth") or 0) > 0:
            skipped += 1
            continue
        wid = by_path.get(os.path.realpath(header["cwd"]))
        if wid is None:
            continue
        for other_id, other in table.items():
            if other_id != wid and session_id in other["sessionIds"]:
                other["sessionIds"] = [sid for sid in other["sessionIds"] if sid != session_id]
                released += 1
        if session_id not in table[wid]["sessionIds"]:
            table[wid]["sessionIds"].append(session_id)
            attached += 1

    for record in table.values():
        record["sessionIds"].sort(key=lambda sid: created_at.get(sid, 0), reverse=True)

    print(f"{'attached' if args.apply else 'would attach'} {attached} session(s), "
          f"released {released} stale claim(s), skipped {skipped} archived/delegated")
    if not args.apply:
        return 0
    backup = state_path.with_name(f"workspace.json.bak-membership-{time.strftime('%Y%m%dT%H%M%S')}")
    backup.write_bytes(state_path.read_bytes())
    tmp = state_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, state_path)
    print(f"wrote {state_path} (backup {backup.name})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
