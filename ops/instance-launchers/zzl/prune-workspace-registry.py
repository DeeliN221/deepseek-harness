#!/usr/bin/env python3
"""Make a Workspace registry self-consistent without inventing rows.

A hand-edited registry survives a delete of a row but leaves its identity in
`global.workspaceIds`; the next boot then aborts validation and `workspaceRegistry`
never activates (no workspace navigation, no directory picker, no task center).
This tool drops identities whose row is gone and appends rows the order forgot,
which is the minimal-loss direction: existing rows always win, nothing is
reconstructed.

Usage:
    prune-workspace-registry.py [--home DSH_HOME] [--apply]
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import time
from pathlib import Path


def prune(data: dict) -> tuple[list[str], list[str]]:
    """Drop dangling order identities and append orphan rows; report both changes."""
    table = data["tables"]["workspaces"]
    order = data["global"]["workspaceIds"]
    kept = [wid for wid in order if wid in table]
    dropped = [wid for wid in order if wid not in table]
    orphans = [wid for wid in table if wid not in kept]
    data["global"]["workspaceIds"] = kept + orphans
    return dropped, orphans


def validate(data: dict) -> list[str]:
    """Re-apply the registry's own invariants before the result reaches boot."""
    problems: list[str] = []
    table = data["tables"]["workspaces"]
    order = data["global"]["workspaceIds"]
    if len(set(order)) != len(order):
        problems.append("registry order repeats an id")
    for wid in order:
        if wid not in table:
            problems.append(f"order references missing workspace {wid}")
    if data["global"].get("initialized") and len(order) != len(table):
        problems.append(f"order={len(order)} but table={len(table)}")
    sessions: dict[str, str] = {}
    paths: set[str] = set()
    for wid, record in table.items():
        if record["path"] in paths:
            problems.append(f"path {record['path']} claimed twice")
        paths.add(record["path"])
        for sid in record["sessionIds"]:
            if sid in sessions:
                problems.append(f"session {sid} accounted twice")
            sessions[sid] = wid
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=os.environ.get("DSH_HOME", "~/dsh/zzl/harness"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    state_path = Path(args.home) / "storages" / "workspace.json"
    data = json.loads(state_path.read_text())
    before = (len(data["global"]["workspaceIds"]), len(data["tables"]["workspaces"]))
    dropped, orphans = prune(data)
    after = (len(data["global"]["workspaceIds"]), len(data["tables"]["workspaces"]))
    if not dropped and not orphans:
        print(f"registry consistent: order={after[0]} table={after[1]}")
        return 0
    print(f"order {before[0]}->{after[0]} table {before[1]}->{after[1]}")
    for wid in dropped:
        print(f"  drop dangling identity {wid}")
    for wid in orphans:
        print(f"  append orphan row {wid} {data['tables']['workspaces'][wid]['path']}")
    problems = validate(data)
    if problems:
        print("validation failed:")
        for problem in problems:
            print("  ", problem)
        return 1
    if not args.apply:
        print("dry run; pass --apply to rewrite the registry")
        return 0
    backup = state_path.with_name(f"workspace.json.bak-prune-{time.strftime('%Y%m%dT%H%M%S')}")
    shutil.copy2(state_path, backup)
    tmp = state_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, state_path)
    print(f"wrote {state_path} (backup {backup.name})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
