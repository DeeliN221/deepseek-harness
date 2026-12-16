/** Per-turn workspace change summaries, the Session event announcing them, and the Host service serving them with their comparisons. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One file changed during a turn, with line counts from git or from the whole-file captures around its file-tool edits. */
export interface WorkspaceChangedFile {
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

/** Files changed during one top-level turn, carried by its `workspace/changes` event. */
export interface WorkspaceChangesSummary {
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

/** One unified-diff hunk with three context lines; every line keeps its `+`, `-`, or space prefix. */
export interface WorkspaceDiffHunk {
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

/** The comparison of one listed file's turn-start and turn-end contents. */
export type WorkspaceFileDiff =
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

/** A read-only comparison or the reason this file cannot be shown. */
export type WorkspaceHistoryDiff = WorkspaceFileDiff | {
  kind: 'unavailable'
  reason: 'summary-only' | 'not-saved' | 'save-denied' | 'disk-full' | 'missing' | 'invalid' | 'denied' | 'read-failed' | 'index'
}

/**
 * What one restore — or the undo of one — did to the files it was asked for,
 * by `display` path, so a reader can tell a written-back file from one left
 * alone and one it could not touch.
 */
export interface WorkspaceRestoreResult {
  /** Files whose previous content was written back, in the order the restore or its undo handled them. */
  restored: string[]
  /** Files left untouched because they changed after the turn ended; `force` restores them too. */
  kept: string[]
  /** Files whose restoration is refused: a binary side, an oversized side, or content this Host cannot read. */
  unsupported: string[]
}

/** One file among a Session's un-acknowledged changes, merged across the turns recorded since the last acknowledgement. */
export interface WorkspacePendingFile {
  /** Path relative to the Session working directory, or an absolute Host path outside it. */
  path: string
  /** The listing's `display` path. */
  display: string
  /** How the accumulated window changed the file, which is what a file-level review acts on. */
  status: 'added' | 'deleted' | 'modified' | 'moved'
}

/**
 * A Session's un-acknowledged changes: every turn recorded since the last
 * acknowledgement, with their files merged by path. The payload is still served
 * when `turns` and `files` are both empty, as long as a restore of this Session
 * can be undone, so an empty list is not by itself "nothing to do".
 */
export interface WorkspacePendingChanges {
  /** Turns still un-acknowledged, oldest first; empty once every recorded turn was acknowledged. */
  turns: number[]
  /**
   * Files any of those turns changed, one entry per path, in `display` order.
   * Empty once every change was accepted or restored, which the payload still
   * reports for its {@link WorkspacePendingChanges.undo}.
   */
  files: WorkspacePendingFile[]
  /** Present while the Session's latest restore can still be undone; absent once nothing is undoable. */
  undo?: {
    /** Always true: an absent `undo` field is what reports that there is nothing to undo. */
    available: true
    /** `display` paths an undo puts back, in the order the restore wrote them. */
    files: string[]
  }
}

/** Serves live snapshots and saved per-file comparisons. */
export interface WorkspaceChanges {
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

/**
 * One `workspace/changes` event.
 *
 * The summary travels with the event — without its snapshot ids, which address a temporary directory — so a
 * conversation keeps showing every turn's changed files after a Host restart and on another device.
 * Saved comparisons stay on the recording Host. Restore requires the live snapshots.
 */
export type WorkspaceChangesEvent = {
  /** The turn this event closes. */
  readonly turn: number
  /** The turn's changed files; absent on an event recorded before the summary traveled with it. */
  readonly summary?: WorkspaceChangesSummary
  /** File index, one-based line and SHA-256 (base64url) of the path, position and unique added text. */
  readonly additions?: readonly (readonly [number, number, string])[]
  /** Host-local comparison digests or capture outcomes in file order. No file text enters the event. */
  readonly previews?: readonly string[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * A completed top-level turn's changed files were summarized. The summary itself rides the event, so readers
     * reconstruct it from the log; only live snapshots allow restore.
     * The latest event for one turn replaces earlier ones, an empty list superseding an earlier record.
     */
    'workspace/changes': WorkspaceChangesEvent
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Per-turn changed-file summaries and comparisons. */
    workspaceChanges: WorkspaceChanges
  }
}
