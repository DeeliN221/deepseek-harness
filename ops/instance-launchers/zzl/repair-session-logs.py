#!/usr/bin/env python3
"""Re-frame stored session logs whose first Zstandard frame is not a lone header.

The persistence reader requires the first frame to hold exactly the header line
(`assertZstdHeaderFrame`); a log rewritten into one frame carries the header plus
every event, so the session is judged corrupt and disappears from `session/list`
even though its content is intact. This tool splits such a log into a header
frame plus a body frame, which is the layout the reader expects.

Usage:
    repair-session-logs.py [--home DSH_HOME] [--apply]

Dry run is the default; `--apply` stops nothing by itself, so stop the instance
first when the files belong to a live one.
"""
from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path

MAGIC = b"\x28\xb5\x2f\xfd"


def frame_bounds(blob: bytes) -> list[tuple[int, int]]:
    """Return (start, end) offsets of every Zstandard frame in a buffer."""
    bounds: list[tuple[int, int]] = []
    offset = 0
    while offset < len(blob):
        if blob[offset:offset + 4] != MAGIC:
            raise ValueError(f"no frame magic at offset {offset}")
        start = offset
        index = offset + 4
        descriptor = blob[index]
        index += 1
        single_segment = (descriptor >> 5) & 1
        fcs_flag = descriptor >> 6
        if not single_segment:
            index += 1
        index += (0, 1, 2, 4)[descriptor & 0b11]
        if fcs_flag == 0:
            index += 1 if single_segment else 0
        else:
            index += (2, 4, 8)[fcs_flag - 1]
        while True:
            header = int.from_bytes(blob[index:index + 3], "little")
            index += 3
            block_type = (header >> 1) & 0b11
            size = header >> 3
            if block_type == 0:
                index += size
            elif block_type == 1:
                index += 1
            elif block_type == 2:
                index += size
            else:
                raise ValueError("reserved block type")
            if header & 1:
                break
        if descriptor & 0b100:
            index += 4
        bounds.append((start, index))
        offset = index
    return bounds


def needs_repair(path: Path) -> tuple[bytes, str] | None:
    """Return the log bytes and a reason when the first frame breaks the header rule."""
    import compression.zstd as zstd

    blob = path.read_bytes()
    bounds = frame_bounds(blob)
    first = zstd.decompress(blob[bounds[0][0]:bounds[0][1]])
    if first.count(b"\n") == 1 and first.endswith(b"\n"):
        return None
    return blob, f"frames={len(bounds)} first_frame_bytes={len(first)}"


def reframe(blob: bytes) -> bytes:
    """Write the header line as its own frame, followed by one frame for the rest."""
    import compression.zstd as zstd

    plaintext = zstd.decompress(blob)
    header, _, body = plaintext.partition(b"\n")
    if not body:
        raise ValueError("log holds no events after the header line")
    return zstd.compress(header + b"\n") + zstd.compress(body)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", default=os.environ.get("DSH_HOME", "~/dsh/zzl/harness"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    sessions = Path(args.home) / "sessions"
    repaired = 0
    for path in sorted(sessions.glob("*/session-*/session.v4.jsonl.zstd")):
        try:
            finding = needs_repair(path)
        except Exception as error:
            print(f"skip {path.parent.name}: {type(error).__name__}: {error}")
            continue
        if finding is None:
            continue
        blob, reason = finding
        print(f"repair {path.parent.name} ({reason})")
        if not args.apply:
            repaired += 1
            continue
        rebuilt = reframe(blob)
        backup = path.with_name(path.name + f".preframe-{time.strftime('%Y%m%dT%H%M%S')}")
        path.rename(backup)
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_bytes(rebuilt)
        os.replace(tmp, path)
        check = needs_repair(path)
        if check is not None:
            print(f"  FAILED verification: {check[1]}")
            return 1
        repaired += 1
    print(f"{'repaired' if args.apply else 'would repair'} {repaired} log(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
