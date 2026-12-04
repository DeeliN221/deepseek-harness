#!/usr/bin/env python3
"""Repair a Workspace registry whose order references rows that no longer exist.

The registry keeps its identity order in `global.workspaceIds` and the rows in
`tables.workspaces`. When a row disappears the order entry survives, and every
boot aborts with `registry order references missing workspace '<id>'`, which
leaves `workspaceRegistry` unavailable: no workspace navigation, no directory
picker, and `workspace/create` is rejected. Workspace identities created by the
2026-12-02 sidebar migration are UUIDv5 of `dsh-workspace:<path>`, so a missing
identity can be matched back to its directory and rebuilt from the stored
session headers, whose first frame names the originating cwd.

Usage:
    repair-workspace-registry.py [--home DSH_HOME] [--root WORKSPACE_ROOT] [--apply]

Dry run is the default; `--apply` copies the registry aside first.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import time
import uuid
from pathlib import Path

TITLE_BY_SUFFIX = {"scheduled": "定时任务"}


def workspace_id(path: str) -> str:
    """Return the deterministic identity the migration assigned to a path."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "dsh-workspace:" + path))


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


def candidate_paths(root: Path, extra: list[Path], depth: int) -> list[str]:
    """Enumerate directories a missing identity could have been registered for."""
    seen: list[str] = []
    roots = [root, *extra]
    for base in roots:
        if not base.is_dir():
            continue
        seen.append(str(base))
        for level in range(1, depth + 1):
            pattern = "/".join(["*"] * level)
            seen.extend(str(path) for path in base.glob(pattern) if path.is_dir())
    return seen


def collect_sessions(sessions_root: Path, path: str) -> tuple[list[str], int]:
    """Return the workspace's stored session ids, newest first, plus the newest creation time."""
    slug = "--" + path.strip("/").replace("/", "-")[:251] + "--"
    matches: list[tuple[int, str]] = []
    target = os.path.realpath(path)
    for folder in sorted((sessions_root / slug).glob("session-*")):
        if not folder.is_dir():
            continue
        header = read_header(folder)
        if header is None:
            continue
        cwd = header.get("cwd")
        if isinstance(cwd, str) and os.path.realpath(cwd) == target:
            matches.append((int(header.get("createdAt") or 0), folder.name))
    matches.sort(reverse=True)
    return [name for _, name in matches], matches[0][0] if matches else 0


def isostamp(epoch_ms: int) -> str:
    """Render a record timestamp the way the registry stores it; fall back to now."""
    moment = time.gmtime(epoch_ms / 1000) if epoch_ms else time.gmtime()
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", moment)


def title_for(path: str) -> str:
    """Pick a display title from the workspace's last path segment."""
    tail = Path(path).name
    return TITLE_BY_SUFFIX.get(tail, tail)


def validate(data: dict) -> list[str]:
    """Re-apply the registry's own invariants before a rewrite reaches boot."""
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
    paths: dict[str, str] = {}
    sessions: dict[str, str] = {}
    for wid, record in table.items():
        if record["path"] in paths:
            problems.append(f"path {record['path']} claimed twice")
        paths[record["path"]] = wid
        for sid in record["sessionIds"]:
            if sid in sessions:
                problems.append(f"session {sid} accounted twice")
            sessions[sid] = wid
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=os.environ.get("DSH_HOME", "~/dsh/zzl/harness"))
    parser.add_argument("--root", default=None, help="workspace root; defaults to DSH_HOME's sibling")
    parser.add_argument("--depth", type=int, default=3)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    harness = Path(args.home)
    state_path = harness / "storages" / "workspace.json"
    sessions_root = harness / "sessions"
    root = Path(args.root) if args.root else harness.parent / "workspace"

    data = json.loads(state_path.read_text())
    table = data["tables"]["workspaces"]
    order = data["global"]["workspaceIds"]
    missing = [wid for wid in order if wid not in table]
    if not missing:
        print(f"registry consistent: order={len(order)} table={len(table)}")
        return 0

    paths = candidate_paths(root, [Path.home(), harness], args.depth)
    identity = {workspace_id(path): path for path in paths}
    rebuilt: dict[str, dict] = {}
    for wid in missing:
        path = identity.get(wid)
        if path is None:
            print(f"UNRESOLVED {wid}: no directory under {root} derives this identity")
            return 1
        session_ids, newest = collect_sessions(sessions_root, path)
        stamp = isostamp(newest)
        rebuilt[wid] = {
            "path": path,
            "title": title_for(path),
            "sessionIds": session_ids,
            "createdAt": stamp,
            "updatedAt": stamp,
        }
        print(f"rebuild {wid} {path} sessions={len(session_ids)}")

    table.update(rebuilt)

    claimed = {sid: wid for wid, record in rebuilt.items() for sid in record["sessionIds"]}
    for wid, record in table.items():
        if wid in rebuilt:
            continue
        stale = [sid for sid in record["sessionIds"] if sid in claimed]
        if stale:
            print(f"move {len(stale)} session(s) from {record['path']} to their own workspace")
            record["sessionIds"] = [sid for sid in record["sessionIds"] if sid not in claimed]

    problems = validate(data)
    if problems:
        print("validation failed:")
        for problem in problems:
            print("  ", problem)
        return 1
    print(f"validation ok: order={len(order)} table={len(table)}")
    if not args.apply:
        print("dry run; pass --apply to rewrite the registry")
        return 0

    backup = state_path.with_name(f"workspace.json.bak-repair-{time.strftime('%Y%m%dT%H%M%S')}")
    shutil.copy2(state_path, backup)
    tmp = state_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, state_path)
    print(f"wrote {state_path} (backup {backup.name})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
