# 产出物

[English](deliverables.md) | 中文

记录一轮交给用户的东西，由 [deliverables 包组](../../packages/deliverables/README.zh.md)拥有：模型通过 `present` 工具声明的文件，记在一个只写日志的 Session 事件里；这一轮自己的工具调用改动的文件，由每个工具调用前后的 git 工作树快照对比得出，git 覆盖不到的路径则由文件工具每次编辑前后的整文件捕获得出，用一个只写日志的事件宣告，并在 Session 存活期间由 Host 服务连同每个所列文件在改动前后的对比一起提供。它们只由客户端读取，Web [产出物插件](../../packages/client/ui-deliverables/README.zh.md)在轮末渲染两者。工具行为、快照机制和配置见 [`tool-present`](../../packages/deliverables/tool-present/README.zh.md) 与 [`workspace-changes`](../../packages/deliverables/workspace-changes/README.zh.md) 的包 README。

源码：[`packages/deliverables/tool-present/src/types.ts`](../../packages/deliverables/tool-present/src/types.ts)、[`packages/deliverables/workspace-changes/src/types.ts`](../../packages/deliverables/workspace-changes/src/types.ts)

补丁调用使用相同的摘要与对比 API。对于 Git 覆盖之外的路径，移动形成源删除与目标新增；停止的提交只贡献实际文件净变化。[采集规则](../../packages/deliverables/workspace-changes/README.zh.md#use-this-package)定义路径选择与观察行为。

## `PresentedFile`：一条声明的交付

```ts type-equiv
/** A declared filesystem file whose current contents remain at its source path. */
interface PresentedFile {
  /** Original absolute path or path relative to the Session working directory. */
  path: string
  /** Optional description supplied by the model. */
  description?: string
}
```

## `WorkspaceChangedFile`：一个改动的文件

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

## `WorkspaceChangesSummary`：一轮的改动摘要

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

## `WorkspaceDiffHunk`：一个 unified diff hunk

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

## `WorkspaceFileDiff`：一个文件的对比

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

## `WorkspaceChangesEvent`：每轮保存的改动记录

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

## `WorkspaceHistoryDiff`：已保存的对比或无法查看的原因

```ts type-equiv
/** A read-only comparison or the reason this file cannot be shown. */
type WorkspaceHistoryDiff = WorkspaceFileDiff | {
  kind: 'unavailable'
  reason: 'summary-only' | 'not-saved' | 'save-denied' | 'disk-full' | 'missing' | 'invalid' | 'denied' | 'read-failed' | 'index'
}
```

## `WorkspaceChanges`：提供摘要与对比的 Host 服务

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

## 持久事件与提供的摘要

`tool-present` 通过声明合并把 `deliverables/presented: { turn; callId; files: PresentedFile[] }` 加入 `SessionEventMap`，每次 `present` 的最终结果成功时追加一条。`workspace-changes` 在顶层轮次结束时追加 `workspace/changes: WorkspaceChangesEvent`。日志中的摘要不含临时快照 ID，Host 重启后仍能显示改动文件卡片。早期事件可能没有摘要。核对事件归属后，调用 `workspaceChanges.history(sessionId, event, index, signal)` 可在记录该事件的 Host 上读取保存的对比。对比仅供查看，不能用于恢复文件。只要记录本轮的 Host 仍保留该 Session，客户端就能通过 `workspaceChanges.summary(sessionId, seq)` 读取完整摘要。`workspaceChanges.diff(sessionId, seq, index, signal)` 按同样的条件对比一个所列文件；`workspaceChanges.restore(sessionId, seq, indexes, options, signal)` 把所选文件写回轮次开始时的内容，删除本轮创建的文件，并在未强制时保留之后被编辑过的文件。`workspaceChanges.pending(sessionId)` 把自 `acknowledge(sessionId)` 或 `acceptPending` 以来记录的每一轮合并成一份清单，条目带上窗口对该文件的文件级改动——新增、删除、移动或修改——并从其最早未确认的基线起对比，因此客户端在对话末尾审核累积的改动。同一轮后来的事件替代先前的，客户端只保留最新一条。生成的[持久化目录](../persistence-catalog.zh.md#deliverablespresented--log-only)记录了两处声明位置。两个事件都不会进入模型请求。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.zh.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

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

Types: [SessionId](core.zh.md)

Source: [`packages/deliverables/workspace-changes/src/types.ts`](../../packages/deliverables/workspace-changes/src/types.ts)
<!-- END GENERATED cordis-surface -->
