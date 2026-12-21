---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-night-mode-goal

English | [中文](2026-12-21-night-mode-goal.zh.md)

## Summary

Adds the durable goal/night Session event for night-mode declarations, skip records, and morning handoffs, and records optional reasoningEffort and fast controls on compaction/summary.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-night-mode-goal
baseline: false
changes:
  - root: "event:compaction/summary"
    previous: "2026-09-16-session-format-v4"
    after: "235f2803b020394c82eb465e13a1b0615c25cff1ad4a909e8675c271e0e3f6fe"
    decision: same-version
  - root: "event:goal/night"
    previous: null
    after: "04554addcc241d2cd45103d0ea5eb4c6f0b430bdbabe94e7e87cdc32ef179d2a"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing goal/change, goal projection, and compaction/summary records remain readable unchanged; an absent night state keeps the previous goal behavior, and old compaction/summary payloads omit the new optional controls. A reader with the new build reconstructs night state from goal/night events validated against the current goal revision and run id. An older reader refuses a Session containing the unknown required goal/night event before execution or tail repair, and ignores the two added optional compaction/summary fields while preserving the recorded summary facts.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/goal packages/compaction/compaction-basic/tests: 11 files, 400 tests passed. pnpm exec tsc -b tsconfig.host.json and tsconfig.client.json: passed. pnpm exec tsc -b packages/goal/goal/tsconfig.json packages/goal/goal-round-driver/tsconfig.json packages/goal/tool-goal/tsconfig.json packages/goal/command-goal/tsconfig.json packages/compaction/compaction-basic/tsconfig.json: passed. pnpm run doc-typecheck: passed. pnpm exec oxlint --deny-warnings on the changed source directories: 0 warnings, 0 errors. pnpm run verify-persistence-changes, verify-persistence-catalog, verify-cordis-catalog, verify-tool-catalog, verify-config-catalog, verify-persistence-formats: passed.

<a id="dev-note"></a>
## Dev Note

None.
