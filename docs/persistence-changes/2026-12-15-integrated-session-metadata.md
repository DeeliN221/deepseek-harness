---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-integrated-session-metadata

English | [中文](2026-12-15-integrated-session-metadata.zh.md)

## Summary

Align the catalog with task Session origins, message sources and prompt section metadata, callback messages, fast model selection and workspace change summaries. The async dispatch declaration follows the latest reminder declaration in integration order.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-integrated-session-metadata
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-12-03-session-origin-rewind"
    after: "d49367d4b7a7d0fde312d4b0d23bddc688134cad70359c3f35e34fdb346d76c9"
    decision: same-version
  - root: "SessionHeader"
    previous: "2026-12-03-session-origin-rewind"
    after: "25f4804b56ce20321012887c07f885d0d2c69cfb982cbf3d75385c093ed5fbee"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-02-callback-bounded-output"
    after: "175309f83b4493e84708344bd072ad91f0885212f4f91c2fbc41eba4be6059ec"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-02-callback-bounded-output"
    after: "98c1db28897ef3d87aa5b4c8b2257d15c778e496822ceeb9c42c7dada7a0d569"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-07-bash-execution-timeout"
    after: "a5c261c8c3d96f5b8e7d720e7369f8b35fd4f7b4e276b5a93bf6105be34e76d6"
    decision: same-version
  - root: "event:model/selection"
    previous: "2026-11-23-acp-execution-events"
    after: "24ff6c0c89dd3b0b54df6cf47cbee5e37dc4ebf42bdb5423e21cc78e20373dd2"
    decision: same-version
  - root: "event:request/header"
    previous: "2026-09-16-session-format-v4"
    after: "aac97f2a09ec405707ba46a15946d7be8769035af8c88292ae0040e6ea393409"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-02-callback-bounded-output"
    after: "52014fc16523c82f0c7aae39fd31ce2bdf5600618498007f96ca5a6050ee57f4"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-02-callback-bounded-output"
    after: "aead2d177d05ee72653dff4224fa37a2d6ff953bbb19a3cc36cd02c3228d995e"
    decision: same-version
  - root: "event:workspace/changes"
    previous: "2026-09-14-workspace-changes-event"
    after: "29d7190dc5e19467d72f9ef069d4962585216fd51709c54e8cd7a647565388ad"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The Session and JSONL validators accept all earlier origins. Readers that do not recognize task origins reject those headers. New source kinds carry attribution alongside the message content. Optional prompt details, fast settings and summaries can be absent in old records. Readers without these fields keep the message content and ignore the extra metadata.

<a id="verification"></a>
## Verification

Compared the catalog with the integrated source before line checks. Reviewed origin validation in the Session and JSONL readers and the four shared message roots in the async dispatch declaration.

<a id="dev-note"></a>
## Dev Note

None.
