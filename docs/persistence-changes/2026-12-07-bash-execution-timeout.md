---
description: "Records bounded Bash execution, resource uncertainty, and durable timeout recovery."
kind: persistence-change
---

# 2026-12-07-bash-execution-timeout

English | [中文](2026-12-07-bash-execution-timeout.zh.md)

## Summary

Adds required Bash execution identity and foreground timeout events, required job deadline and resource-uncertainty events, and optional execution budget and stop-confirmation metadata on job registration, settlement, and callback snapshots.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-bash-execution-timeout
baseline: false
changes:
  - root: "event:bash/execution-registered"
    previous: null
    after: "80f06aedf175b383b02072459413973910ac17de3e8b013690dbde25922e8b58"
    decision: same-version
  - root: "event:bash/execution-timeout"
    previous: null
    after: "a7022706eb27f48141fe006645295f6e7d7d140a8a2f0d9e246940e453a2597e"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-02-callback-bounded-output"
    after: "5274363173d06e6132bf8e7a89e141727a910340162bc6ef11446824b99976a8"
    decision: same-version
  - root: "event:job/callback-collection"
    previous: "2026-12-02-callback-bounded-output"
    after: "f4be3c18889b3b6116580e18bd880a312232c9be59354b552e6f1d8ec40c04af"
    decision: same-version
  - root: "event:job/execution-timeout"
    previous: null
    after: "48064fbc4a16f828d9082d896ab261fc6ffbff95198285489770dc27b067f019"
    decision: same-version
  - root: "event:job/registered"
    previous: "2026-09-30-job-session-lifecycle"
    after: "cb685a5443e3e748e74dab7686386b1063f24fc1e3f3609abc8ffec3e05d006d"
    decision: same-version
  - root: "event:job/resources-unconfirmed"
    previous: null
    after: "c026d12b8635491eb5ab4d071d5a9b2a46e2b80d7111696915ac0d77d7333dfc"
    decision: same-version
  - root: "event:job/settled"
    previous: "2026-09-30-job-session-lifecycle"
    after: "c01e9dddba6328bd01786a6ba2f0affb4db119ba9592d7ca353f10dd5b9c0e98"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records without budget metadata retain their meaning. Current readers replay recovery counts and resource uncertainty from the required events, retaining unconfirmed work across user input and reload. Readers without these event discriminators refuse affected logs before continuation rather than silently dropping recovery restrictions. Optional registration, settlement, and callback fields preserve omission behavior; they never authorize an overlapping execution. Existing attribution metadata remains preserved by the Session reader. The Session header, event envelope, and finalized baseline remain unchanged. Callback checkpoint version 9 rebuilds its local cache. This record acknowledges only the eight Bash/job roots; the unrelated pre-existing inbox history fork remains independently visible to the global verifier.

<a id="verification"></a>
## Verification

Jobs behavior: 251 tests passed. Bash admission tests cover promotion without budget renewal, explicit background expiry, preparation cancellation, managed-range confirmation, foreground timeout counting, target-origin settlement, unchanged-command refusal, request caps, user reset, and checkpoint/suffix replay. A real headless CLI replay verifies expiry, refusal of the same operation, and successful smaller recovery; the TypeScript SDK Bash replay and Python SDK deadline/uncertainty output checks pass. Scoped history validation checks these eight complete after schemas against their actual per-root predecessors without changing the pre-existing fork or any finalized record. The full build:artifacts and subsequent build:check pass.

<a id="dev-note"></a>
## Dev Note

None.
