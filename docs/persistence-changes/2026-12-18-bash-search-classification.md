---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-bash-search-classification

English | [中文](2026-12-18-bash-search-classification.zh.md)

## Summary

Records whether the admitted Bash job consists only of searches and output filters in an optional field.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-bash-search-classification
baseline: false
changes:
  - root: "event:bash/execution-registered"
    previous: "2026-12-07-bash-execution-timeout"
    after: "9e8ea6aaa820ada4f0bbf1f177828ef6306b93e772e5dc774c97e3812a7b5e10"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing Session records may omit searchOnly. The reader derives legacy job classification from the recorded job label and keeps earlier foreground timeout markers in search recovery. New registrations record the actual classification before job settlement so a shortened job label cannot change recovery admission. The Session version and existing discriminators are unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/shell/tool-bash/tests: 307 tests passed, including legacy event replay, explicit classification of truncated labels, and checkpoint suffix replay.

<a id="dev-note"></a>
## Dev Note

None.
