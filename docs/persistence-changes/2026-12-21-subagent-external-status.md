---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-subagent-external-status

English | [中文](2026-12-21-subagent-external-status.zh.md)

## Summary

The parent Session records each external child run’s status in `subagent/external-status`. The event requires `childId`, `runId`, and `status`. The writer stays at V4.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-subagent-external-status
baseline: false
changes:
  - root: "event:subagent/external-status"
    previous: null
    after: "c534c9947eefb82d8a063c5c9d432ed7f1e580064db1cdf783783e0f5a64141f"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

New readers restore historical `subagent/catalog` entries without inferring an outcome when no status event exists. A `running` event identifies the run. A terminal event records `succeeded`, `failed`, or `cancelled`. Older V4 readers reject the unknown required event before resuming or appending to the Session. JSONL recovery leaves the log intact.

<a id="verification"></a>
## Verification

`pnpm exec vitest run --no-cache` passed 97 tests across the subagent catalog, V4 codec, validation and open vocabulary, SQLite relationships, and JSONL current-event admission suites. The catalog tests cover historical children and run outcomes. The JSONL tests check that refusal preserves the original bytes.

<a id="dev-note"></a>
## Dev Note

None.
