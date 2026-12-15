---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-workspace-line-checks

English | [中文](2026-12-15-workspace-line-checks.zh.md)

## Summary

A workspace change event can carry the file index, original line number and SHA-256 digest for unique nonblank additions in the working directory. Events retain up to 768 entries, without an extra copy of the text.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-workspace-line-checks
baseline: false
changes:
  - root: "event:workspace/changes"
    previous: "2026-12-15-integrated-session-metadata"
    after: "06e5c5d1f042f8e817b82643c4eda692b30a362d2e5bf48708047938434aafbe"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Readers without this optional field still display the summary. Events without digests provide no historical line matches. The Host checks only the owning Session in its original directory and does not restore old snapshots.

<a id="verification"></a>
## Verification

The workspace changes and Web deliverables suites passed 304 tests, including historical summary access, repeated and moved lines, and refusal of inherited events.

<a id="dev-note"></a>
## Dev Note

None.
