---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-20-snapshot-prune

English | [中文](2026-12-20-snapshot-prune.zh.md)

## Summary

A developer message tagged `snapshot-prune` retires an older skill catalog or runtime context from the model request. Its content is empty and the original publication remains in the Session log.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-20-snapshot-prune
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-15-integrated-session-metadata"
    after: "c6f9103c516229a070ab263764674bd9030865cf97b13a547a9327d20cb4ab3d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-15-integrated-session-metadata"
    after: "25715bb47e23868b7b0effedfba690e9e9fd1aefbcc33ad3f25987e134ab89d8"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-15-integrated-session-metadata"
    after: "03a09e357814018ef58844d01819513ce3a8f9cffa49da675c2c82a384edb6b6"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-15-integrated-session-metadata"
    after: "afed1fcfc48588bb1e47f7b059bff834115c8ac4e3c4fcd8963bbcc848d76a82"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-15-integrated-session-metadata"
    after: "65827f6af28881c7f238d0d437fd50f680ccdeddccf60e091b2abe41a89a446c"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older readers already apply the replacement using `surfaceOp` and omit empty developer messages when deriving requests. The new source label needs no interpretation. New readers reconstruct visible publications in existing Sessions and retire older copies on request admission. No existing event or source changes its meaning.

<a id="verification"></a>
## Verification

The compaction loader test restores interleaved catalogs and runtime context, checks the derived messages and token price, and replays the replacements without writing them again. Agent loop tests cover retries and the Session store checks empty developer messages on replay.

<a id="dev-note"></a>
## Dev Note

None.
