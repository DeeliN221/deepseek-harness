---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-workspace-change-previews

English | [中文](2026-12-16-workspace-change-previews.zh.md)

## Summary

Completed turns can record a per-file comparison reference or capture status in the optional previews field.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-workspace-change-previews
baseline: false
changes:
  - root: "event:workspace/changes"
    previous: "2026-12-15-workspace-line-checks"
    after: "4d511d703782c48800d6a6447f54a18a7debe98231473a1f1e4537e952db9d89"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Earlier readers use the unchanged summary and ignore previews. When the field is absent, newer readers can still list files and report which comparisons are unavailable. Only live snapshots support restore.

<a id="verification"></a>
## Verification

The workspace-changes loader test reads a saved comparison after Session disposal. The ui-deliverables Host tests read older summaries without previews and reject inherited events.

<a id="dev-note"></a>
## Dev Note

None.
