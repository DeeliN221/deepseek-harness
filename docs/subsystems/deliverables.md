# Deliverables

English | [中文](deliverables.zh.md)

What a turn hands to the user, owned by the [deliverables package group](../../packages/deliverables/README.md): the files the model declared through the `present` tool, recorded in a log-only Session event, and the files the turn's own tool calls changed, summarized from git working-tree snapshots bracketing each tool call plus whole-file captures around each file-tool edit for the paths git does not cover, announced by a log-only event and served by a Host service while the Session lives together with each listed file's before-and-after comparison. Only clients read them; the Web [deliverables plugin](../../packages/client/ui-deliverables/README.md) renders both at the end of the turn. Tool behavior, snapshot mechanics, and configuration are on the package READMEs for [`tool-present`](../../packages/deliverables/tool-present/README.md) and [`workspace-changes`](../../packages/deliverables/workspace-changes/README.md).

Sources: [`packages/deliverables/tool-present/src/types.ts`](../../packages/deliverables/tool-present/src/types.ts), [`packages/deliverables/workspace-changes/src/types.ts`](../../packages/deliverables/workspace-changes/src/types.ts)

Patch calls use the same summary and comparison APIs. For paths outside Git coverage, a move contributes a deleted source and an added destination; a stopped commit contributes only actual net file changes. The [capture rules](../../packages/deliverables/workspace-changes/README.md#use-this-package) define path selection and observation behavior.

## `PresentedFile` — one declared delivery

```ts type-equiv
/** A declared filesystem file whose current contents remain at its source path. */
interface PresentedFile {
  /** Original absolute path or path relative to the Session working directory. */
  path: string
  /** Optional description supplied by the model. */
  description?: string
}
```

## `WorkspaceChangedFile` — one changed file

```ts type-equiv
/** One file changed during a turn, with line counts from git or from the whole-file captures around its file-tool edits. */
interface WorkspaceChangedFile {
  /** Path relative to the Session working directory, or an absolute Host path outside it. */
  path: string
  /**
   * Sort key and label: the relative path inside the working directory, a
   * `../` path for repository files above it, a `~` path under the home
   * directory, otherwise the absolute path. Always slash-separated.
   */
  display: string
  /** Lines added; zero for a binary or oversized file. */
  added: number
  /** Lines deleted; zero for a binary or oversized file. */
  deleted: number
  /** Present when git reported the file as binary, or when a captured side holds a NUL byte. */
  binary?: true
  /** Present when a captured side exceeded the plugin's `maxFileBytes`; the file is listed without counts or comparison. */
  oversized?: true
}
```

## `WorkspaceChangesSummary` — one turn's change summary

```ts type-equiv
/** Files changed during one top-level turn, carried by its `workspace/changes` event. */
interface WorkspaceChangesSummary {
  /** The turn whose file changes this summary describes. */
  turn: number
  /** The Session working directory `path` values are relative to, as it stood when the turn started. */
  cwd: string
  /** Changed files in `display` order, capped at the plugin's `maxFiles`. */
  files: WorkspaceChangedFile[]
  /** Complete changed-file count, including files omitted by the cap. */
  total: number
  /** Lines added over every changed file, including files omitted by the cap. */
  added: number
  /** Lines deleted over every changed file, including files omitted by the cap. */
  deleted: number
  /**
   * Git tree ids of the before and after content trees of the turn's recorded changes;
   * absent when no repository-covered change was recorded.
   */
  snapshot?: { before: string; after: string }
}
```

## `WorkspaceDiffHunk` — one unified-diff hunk

```ts type-equiv
/** One unified-diff hunk with three context lines; every line keeps its `+`, `-`, or space prefix. */
interface WorkspaceDiffHunk {
  /** First line of the hunk in the turn-start content, 1-based; a side without lines starts at 1 with zero lines. */
  oldStart: number
  /** Lines of the hunk taken from the turn-start content. */
  oldLines: number
  /** First line of the hunk in the turn-end content, 1-based; a side without lines starts at 1 with zero lines. */
  newStart: number
  /** Lines of the hunk taken from the turn-end content. */
  newLines: number
  /** Hunk body in order, each line prefixed with `+`, `-`, or a space. */
  lines: string[]
}
```

## `WorkspaceFileDiff` — one file's comparison

```ts type-equiv
/** The comparison of one listed file's turn-start and turn-end contents. */
type WorkspaceFileDiff =
  | {
    kind: 'text'
    /** Present only on a historical comparison reconstructed from Git. */
    recovered?: true
    /** Original path when the turn renamed this file. */
    previousPath?: string
    /** The listed file's `path`. */
    path: string
    /** The listed file's `display`. */
    display: string
    /** Whether the file existed at turn start. */
    before: boolean
    /** Whether the file existed at turn end. */
    after: boolean
    /** Hunks in file order; empty when both sides hold the same lines. */
    hunks: WorkspaceDiffHunk[]
    /** True when the line comparison exceeded the plugin's `diffTimeoutMs` and every line is shown as replaced. */
    coarse: boolean
  }
  /** A side git reported as binary or that holds a NUL byte; no lines are served. */
  | { kind: 'binary'; path: string; display: string }
  /** A side larger than the plugin's `maxFileBytes`; no lines are served. */
  | { kind: 'oversized'; path: string; display: string }
```

## `WorkspaceChangesEvent` — changes recorded for a turn

```ts type-equiv
/**
 * One `workspace/changes` event.
 *
 * The summary travels with the event — without its snapshot ids, which address a temporary directory — so a
 * conversation keeps showing every turn's changed files after a Host restart and on another device.
 * Saved comparisons stay on the recording Host. Restore requires the live snapshots.
 */
type WorkspaceChangesEvent = {
  /** The turn this event closes. */
  readonly turn: number
  /** The turn's changed files; absent on an event recorded before the summary traveled with it. */
  readonly summary?: WorkspaceChangesSummary
  /** File index, one-based line and SHA-256 (base64url) of the path, position and unique added text. */
  readonly additions?: readonly (readonly [number, number, string])[]
  /** Host-local comparison digests or capture outcomes in file order. No file text enters the event. */
  readonly previews?: readonly string[]
}
```

## `WorkspaceHistoryDiff` — saved comparison or reason it is unavailable

```ts type-equiv
/** A read-only comparison or the reason this file cannot be shown. */
type WorkspaceHistoryDiff = WorkspaceFileDiff | {
  kind: 'unavailable'
  reason: 'summary-only' | 'not-saved' | 'save-denied' | 'disk-full' | 'missing' | 'invalid' | 'denied' | 'read-failed' | 'index'
}
```

## `WorkspaceChanges` — the Host service serving summaries and comparisons

```ts type-equiv
/** Serves live snapshots and saved per-file comparisons. */
interface WorkspaceChanges {
  /**
   * The summary announced by one `workspace/changes` event.
   * @param sessionId - the Session that appended the event.
   * @param seq - the event's sequence number.
   * @returns the summary, or undefined once its Session was disposed or when this Host never recorded it.
   */
  summary(sessionId: SessionId, seq: number): WorkspaceChangesSummary | undefined
  /**
   * Compare one listed file's contents at turn start and turn end.
   * @param sessionId - the Session that appended the event.
   * @param seq - the event's sequence number.
   * @param index - the file's index in the summary's `files`.
   * @param signal - cancels the reads.
   * @returns the comparison, or undefined once its Session was disposed, when this Host never recorded it, or when no file has that index.
   * @throws when a snapshot read fails for a live Session.
   */
  diff(sessionId: SessionId, seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>
  /**
   * Read one saved comparison without opening the working copy or enabling restore.
   * @param sessionId - the owner verified by the caller.
   * @param event - the owned change announcement read from that Session.
   * @param index - the file position in the announcement.
   * @param signal - cancels the read.
   * @returns the recorded comparison or a per-file explanation.
   */
  history(
    sessionId: SessionId, event: { seq: number; time: number; data: WorkspaceChangesEvent }, index: number, signal: AbortSignal,
  ): Promise<WorkspaceHistoryDiff>
  /**
   * Write a recorded turn's turn-start content back for the listed files it
   * changed. A file whose current content differs from what the turn left
   * behind is treated as edited since and is kept rather than overwritten,
   * unless `options.force` is set. A file the turn renamed goes back to its old
   * path and the path the turn left behind is removed, unless the old path
   * holds another turn's content by now. What the restore overwrote is kept in
   * memory, so {@link WorkspaceChanges.undoRestore} can put it back.
   * @param sessionId - the Session that appended the event.
   * @param seq - the event's sequence number.
   * @param indexes - indexes in the summary's `files` to restore; every listed file when omitted.
   * @param options - `force` restores files that changed after the turn ended.
   * @param signal - cancels the writes between files.
   * @returns what each selected file's restore did, or undefined for an unknown sequence, index, or disposed Session.
   */
  restore(
    sessionId: SessionId,
    seq: number,
    indexes: readonly number[] | undefined,
    options: { force?: boolean },
    signal: AbortSignal,
  ): Promise<WorkspaceRestoreResult | undefined>
  /**
   * The Session's un-acknowledged changes, merged by path across every turn
   * recorded since the last {@link WorkspaceChanges.acknowledge}, so a reader
   * reviews the accumulated list instead of one turn at a time.
   * @param sessionId - the Session to read.
   * @returns the accumulated changes, or undefined when nothing is pending or the Session is gone.
   */
  pending(sessionId: SessionId): WorkspacePendingChanges | undefined
  /**
   * Compare one file of {@link WorkspaceChanges.pending} from its earliest
   * un-acknowledged turn-start content to its latest recorded content.
   * @param sessionId - the Session to read.
   * @param index - the file's index in the pending `files`.
   * @param signal - cancels the reads.
   * @returns the comparison, or undefined when nothing is pending or no file has that index.
   */
  pendingDiff(sessionId: SessionId, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>
  /**
   * Mark every turn recorded so far as reviewed, so the pending list starts
   * over from the next recorded turn.
   * @param sessionId - the Session to acknowledge.
   * @returns true when some turn was still un-acknowledged.
   */
  acknowledge(sessionId: SessionId): boolean
  /**
   * Accept accumulated changes so they leave the pending list without touching
   * the files; a later turn that changes the path lists it again.
   * @param sessionId - the Session to accept.
   * @param paths - the pending files' `display` paths, or every pending file when omitted.
   * @returns how many files left the list.
   */
  acceptPending(sessionId: SessionId, paths?: readonly string[]): number
  /**
   * Write the accumulated turn-start content back for pending files, keeping a
   * file that changed after its last turn unless `options.force` is set. A path
   * the window renamed is put back at the earliest un-acknowledged old path,
   * and every path the window passed through is removed.
   * @param sessionId - the Session to restore.
   * @param indexes - indexes in the pending `files` to restore, or every pending file when omitted.
   * @param options - `force` restores files that changed since their last turn ended.
   * @param signal - cancels the writes between files.
   * @returns what each selected file's restore did, or undefined while nothing is pending.
   */
  restorePending(
    sessionId: SessionId,
    indexes: readonly number[] | undefined,
    options: { force?: boolean },
    signal: AbortSignal,
  ): Promise<WorkspaceRestoreResult | undefined>
  /**
   * Put back what the Session's latest restore overwrote: a path that restore
   * created is removed again, one it rewrote gets its previous content, and a
   * rename is put back on both ends. A file edited after the restore is kept
   * rather than overwritten, and one undo consumes the batch, so a second call
   * has nothing to do.
   * @param sessionId - the Session whose restore to undo.
   * @param signal - cancels the writes between files.
   * @returns what each restored file's undo did, or undefined when no restore of that Session is undoable.
   */
  undoRestore(sessionId: SessionId, signal: AbortSignal): Promise<WorkspaceRestoreResult | undefined>
}
```

## Durable events and the served summary

`tool-present` declaration-merges `deliverables/presented: { turn; callId; files: PresentedFile[] }` into `SessionEventMap`, appended once per successful final `present` result. `workspace-changes` appends `workspace/changes: WorkspaceChangesEvent` when a top-level turn stops. The logged summary omits temporary snapshot IDs and lets the client display the changed-files card after a Host restart. Older events may lack a summary. After verifying that the Session owns the event, call `workspaceChanges.history(sessionId, event, index, signal)` to read a saved comparison on the recording Host. It cannot restore files. The recording Host serves the full summary through `workspaceChanges.summary(sessionId, seq)` until Session disposal. `workspaceChanges.diff(sessionId, seq, index, signal)` compares one listed file on the same terms, and `workspaceChanges.restore(sessionId, seq, indexes, options, signal)` writes the selected files' turn-start content back, removing a file the turn created and keeping a file edited since unless forced. `workspaceChanges.pending(sessionId)` merges every turn recorded since `acknowledge(sessionId)` or `acceptPending` into one list whose entries carry the window's file-level change — added, deleted, moved, or modified — and compare from their earliest un-acknowledged baseline, so a client reviews accumulated changes at the end of the conversation. A later event for the same turn replaces the earlier one, so a client keeps only the latest. The generated [persistence catalog](../persistence-catalog.md#deliverablespresented--log-only) records both declaration sites. Neither event reaches the model.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxworkspacechanges--workspacechanges"></a>

### `ctx.workspaceChanges` — `WorkspaceChanges`

Serves live snapshots and saved per-file comparisons.

```ts cordis-catalog
/**
 * The summary announced by one `workspace/changes` event.
 * @param sessionId - the Session that appended the event.
 * @param seq - the event's sequence number.
 * @returns the summary, or undefined once its Session was disposed or when this Host never recorded it.
 */
summary(sessionId: SessionId, seq: number): WorkspaceChangesSummary | undefined

/**
 * Compare one listed file's contents at turn start and turn end.
 * @param sessionId - the Session that appended the event.
 * @param seq - the event's sequence number.
 * @param index - the file's index in the summary's `files`.
 * @param signal - cancels the reads.
 * @returns the comparison, or undefined once its Session was disposed, when this Host never recorded it, or when no file has that index.
 * @throws when a snapshot read fails for a live Session.
 */
diff(sessionId: SessionId, seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>

/**
 * Read one saved comparison without opening the working copy or enabling restore.
 * @param sessionId - the owner verified by the caller.
 * @param event - the owned change announcement read from that Session.
 * @param index - the file position in the announcement.
 * @param signal - cancels the read.
 * @returns the recorded comparison or a per-file explanation.
 */
history( sessionId: SessionId, event: { seq: number; time: number; data: WorkspaceChangesEvent }, index: number, signal: AbortSignal, ): Promise<WorkspaceHistoryDiff>

/**
 * Write a recorded turn's turn-start content back for the listed files it
 * changed. A file whose current content differs from what the turn left
 * behind is treated as edited since and is kept rather than overwritten,
 * unless `options.force` is set. A file the turn renamed goes back to its old
 * path and the path the turn left behind is removed, unless the old path
 * holds another turn's content by now. What the restore overwrote is kept in
 * memory, so {@link WorkspaceChanges.undoRestore} can put it back.
 * @param sessionId - the Session that appended the event.
 * @param seq - the event's sequence number.
 * @param indexes - indexes in the summary's `files` to restore; every listed file when omitted.
 * @param options - `force` restores files that changed after the turn ended.
 * @param signal - cancels the writes between files.
 * @returns what each selected file's restore did, or undefined for an unknown sequence, index, or disposed Session.
 */
restore( sessionId: SessionId, seq: number, indexes: readonly number[] | undefined, options: { force?: boolean }, signal: AbortSignal, ): Promise<WorkspaceRestoreResult | undefined>

/**
 * The Session's un-acknowledged changes, merged by path across every turn
 * recorded since the last {@link WorkspaceChanges.acknowledge}, so a reader
 * reviews the accumulated list instead of one turn at a time.
 * @param sessionId - the Session to read.
 * @returns the accumulated changes, or undefined when nothing is pending or the Session is gone.
 */
pending(sessionId: SessionId): WorkspacePendingChanges | undefined

/**
 * Compare one file of {@link WorkspaceChanges.pending} from its earliest
 * un-acknowledged turn-start content to its latest recorded content.
 * @param sessionId - the Session to read.
 * @param index - the file's index in the pending `files`.
 * @param signal - cancels the reads.
 * @returns the comparison, or undefined when nothing is pending or no file has that index.
 */
pendingDiff(sessionId: SessionId, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>

/**
 * Mark every turn recorded so far as reviewed, so the pending list starts
 * over from the next recorded turn.
 * @param sessionId - the Session to acknowledge.
 * @returns true when some turn was still un-acknowledged.
 */
acknowledge(sessionId: SessionId): boolean

/**
 * Accept accumulated changes so they leave the pending list without touching
 * the files; a later turn that changes the path lists it again.
 * @param sessionId - the Session to accept.
 * @param paths - the pending files' `display` paths, or every pending file when omitted.
 * @returns how many files left the list.
 */
acceptPending(sessionId: SessionId, paths?: readonly string[]): number

/**
 * Write the accumulated turn-start content back for pending files, keeping a
 * file that changed after its last turn unless `options.force` is set. A path
 * the window renamed is put back at the earliest un-acknowledged old path,
 * and every path the window passed through is removed.
 * @param sessionId - the Session to restore.
 * @param indexes - indexes in the pending `files` to restore, or every pending file when omitted.
 * @param options - `force` restores files that changed since their last turn ended.
 * @param signal - cancels the writes between files.
 * @returns what each selected file's restore did, or undefined while nothing is pending.
 */
restorePending( sessionId: SessionId, indexes: readonly number[] | undefined, options: { force?: boolean }, signal: AbortSignal, ): Promise<WorkspaceRestoreResult | undefined>

/**
 * Put back what the Session's latest restore overwrote: a path that restore
 * created is removed again, one it rewrote gets its previous content, and a
 * rename is put back on both ends. A file edited after the restore is kept
 * rather than overwritten, and one undo consumes the batch, so a second call
 * has nothing to do.
 * @param sessionId - the Session whose restore to undo.
 * @param signal - cancels the writes between files.
 * @returns what each restored file's undo did, or undefined when no restore of that Session is undoable.
 */
undoRestore(sessionId: SessionId, signal: AbortSignal): Promise<WorkspaceRestoreResult | undefined>
```

Types: [SessionId](core.md)

Source: [`packages/deliverables/workspace-changes/src/types.ts`](../../packages/deliverables/workspace-changes/src/types.ts)
<!-- END GENERATED cordis-surface -->
