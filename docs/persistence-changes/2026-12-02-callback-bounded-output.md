---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-02-callback-bounded-output

English | [中文](2026-12-02-callback-bounded-output.zh.md)

## Summary

Adds the required background-job completion callback events (`job/callback`, `job/callback-delivered`, `job/callback-wake`, `job/callback-collection`, `job/callback-preparation-failed`), the host-only `tool-jobs/callbacks` projection (`stateVersion: 7`), and the bounded output payload that those events persist. `job/callback` and `job/callback-collection` gain an optional `truncation` fact (`originalBytes`, `keptBytes`, `omittedBytes`, plus an optional cumulative produced size when the ring already dropped bytes this read never saw); persisted job-snapshot `label`/`detail` copies are bounded with an explicit omission marker while registry values stay raw. The event family is required on read: recovery deduplication and wake budgeting depend on it, so none of these events carries `ignorable`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-callback-bounded-output
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-23-session-async-dispatch"
    after: "582661c01adc5532b3d3b4efde4dcb00c4a76f9a079228c34c198a7f73d3e454"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-23-session-async-dispatch"
    after: "02bdf9302a024c84548200e29663392854a70c43ac45c1d6846797f8c95f9ca4"
    decision: same-version
  - root: "event:job/callback"
    previous: null
    after: "e41f4a4daf7e39aab8d73fdb3517399a498295d098021be600817326cf7ff737"
    decision: same-version
  - root: "event:job/callback-collection"
    previous: null
    after: "34d5ee57dbbf69a6a891e67bfa1f734f5f05f4b19f8b6bbbc3d4be8e7acebf26"
    decision: same-version
  - root: "event:job/callback-delivered"
    previous: null
    after: "e56cdc6ca9650309b25493bbcf6fc6e80092be265d9137596444fc322d2cb1f2"
    decision: same-version
  - root: "event:job/callback-preparation-failed"
    previous: null
    after: "ed8e7753b8e56faa8887461aa9102e84fc24fd8aa3bbfa9b488563cd188105ad"
    decision: same-version
  - root: "event:job/callback-wake"
    previous: null
    after: "6da2e28a12b2945941a82ac805b0dd12251375f7cd61bf262146be3a9adaf466"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-23-session-async-dispatch"
    after: "768900a1f1a9509aba5cee8f44074e4f2209a7f94e6a4fda4a9dc1213edd21c2"
    decision: same-version
  - root: "event:todo/write"
    previous: "2026-09-11-initial"
    after: "e5cfc5cd29f886bc8b691f2a7d35de0f35211b7f0c0e630973cd8892f082d100"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-23-session-async-dispatch"
    after: "8e6ce1ff81a7c9bd29fe3eeecaf9ed5765908ce60ab43c028f1836fb77bc4590"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Forward: a reader of this build opens older logs without callback events (empty projection) and older `user/message` notices without `jobId`. The new `truncation` fact is optional, so events written by an earlier callback build remain readable. Backward: the session format version is unchanged (`SESSION_FORMAT_VERSION` 4), but released readers (0.2.16 and the currently deployed 0.2.18) refuse every one of these events with `SessionFormatUnsupportedError` because the types are absent from their `KNOWN_SESSION_EVENT_TYPES`; this was measured with each release's own `validateStoredEvents`, including event data carrying the new `truncation` field, with `job/registered` as the accepted control. A Session containing any callback event therefore cannot be read by a released reader: rolling back requires a new-build export or migration, or a consistent snapshot taken before the first callback write. A rolled-back session may be writable; it gains optional projection cache data; older builds ignore the projection state and fold from events, so no migration is required for the projection version.

<a id="verification"></a>
## Verification

Real JSONL Session tests cover: an idle wake after a real 45 s background command without extra human input; two process-level SIGKILL cold reassemblies (notice delivered once, durable withdrawal preserved); a truncated-log cold reopen where the persisted bounded text and its `truncation` facts are returned instead of the missing raw output; a 100 MB stream bounded to the configured ceiling (with `retainBytes` large enough to materialize it); quote- and control-character payloads measured against `JSON.stringify` (the encoded-byte oracle) including producer caps below, equal to, and above the deployment ceiling; a 2 MB kill reason and a 100 KB producer label; an 8-byte producer cap whose facts survive a cold reopen; `job/settled` and `job_list` bounded event copies; and the persistence/config/session-format catalog checks plus `pnpm run typecheck` (5/5) and the full jobs/shell/session suite. Released-reader refusal above was measured with the shipped 0.2.16 and 0.2.18 packages. Physical power loss, the 0.2.17 reader, and native PowerShell integration were not exercised and are not claimed.

<a id="dev-note"></a>
## Dev Note

None.
