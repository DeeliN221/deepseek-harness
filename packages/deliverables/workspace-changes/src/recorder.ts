/** Per-Session turn recorder: tool-call windows, captures around file-tool edits, the changed-file record,
 * and the records kept until disposal. */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { captureFile, sameCapture, type Capture } from './capture.ts'
import { compareText } from './compare.ts'
import {
  blobText, diffChanges, diffTrees, gitlinkPaths, headTree, ignoredPaths, locateGitWorkspace, snapshotTree, treeBlob,
  treeEntries, writeEntryTree, type GitRunner, type GitWorkspace, type IndexEntry,
} from './git.ts'
import { saveHistory } from './history.ts'
import type { NumstatEntry, TreeChange } from './numstat.ts'
import { canonicalPath, compareDisplay, displayPathOf, durablePathOf, isInside, isTemporaryPath, temporaryRoots, toPosix } from './paths.ts'
import type {
  WorkspaceChangedFile, WorkspaceChangesSummary, WorkspaceFileDiff, WorkspacePendingChanges, WorkspacePendingFile, WorkspaceRestoreResult,
} from './types.ts'

/** Facts shared by every recorder of one plugin instance. */
export interface RecorderEnvironment {
  /** Resolves to the runner, or null when git is unavailable and no snapshot is taken. */
  git: Promise<GitRunner | null>
  /** Host-private directory for read-only comparisons, when enabled. */
  historyRoot?: string
  /** Directory that receives each Session's temporary directory. */
  tempRoot: string
  /** Maximum files carried by one summary. */
  maxFiles: number
  /** Inclusive byte cap on a captured copy and on a snapshot blob read for a comparison. */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
  /** Failure reporter; a failed turn records nothing and the next turn retries. */
  warn: (message: string) => void
}

/** Canonical paths every comparison and display uses, resolved when a turn opens. */
interface Paths {
  /** Canonical Session directory for repository discovery and display paths. */
  cwd: string
  /** Canonical home directory abbreviated as `~` in display paths. */
  home: string
  /** Temporary roots whose files outside the workspace never enter a summary. */
  temporaryRoots: readonly string[]
}

/** The repository enclosing the working directory and the runner that snapshots it. */
interface Repository {
  git: GitRunner
  workspace: GitWorkspace
}

/** One open tool call's pre-change working-tree snapshot and HEAD tree. */
interface ToolWindow {
  /** Private snapshot tree taken before the call ran. */
  before: string
  /** HEAD tree of the checkout before the call ran, when it had one. */
  headBefore: string | undefined
}

/**
 * One repository-covered path this turn's tool calls changed, from the earliest
 * content before the first change to the latest content after the last one.
 */
interface TrackedChange {
  /** Repository-relative path holding the content before the first change. */
  firstPath: string
  /** Snapshot tree holding the content before the first change. */
  firstTree: string
  /** Whether the path held a file before the first change. */
  firstPresent: boolean
  /** Repository-relative path the lineage holds after the latest change. */
  path: string
  /** Snapshot tree holding the content after the latest change. */
  lastTree: string
  /** Whether the path holds a file after the latest change. */
  lastPresent: boolean
}

/** Where one readable side of a listed file's content lives. */
type ContentSource =
  /** A path in a snapshot tree; absence, size, and text are read from git when asked for. */
  | { kind: 'snapshot'; repository: Repository; tree: string; path: string }
  | Exclude<Capture, { kind: 'oversized' }>

/**
 * What a listed file's comparison is served from: a refusal decided when the
 * turn was recorded, or the two sides to read and compare when asked for.
 */
type FileSources =
  | { refusal: 'binary' | 'oversized' }
  | { refusal?: undefined; before: ContentSource; after: ContentSource }

/** How one turn changed a path: the file-level fact the accumulated review reports, apart from its line counts. */
type TurnChange = 'added' | 'deleted' | 'modified' | 'moved'

/** Where one listed file's baseline content belongs once a restore reverts its change. */
interface Revert {
  /** Absolute path the change left behind: a restore removes it or puts the baseline over it. */
  current: string
  /** Absolute path the baseline content belongs at, which is the old path of a rename. */
  baseline: string
}

/** One path a restore wrote, with the content an undo of that restore puts back. */
interface UndoFile {
  /** Absolute path the restore wrote or removed. */
  absolute: string
  /** Content before the restore, which an undo puts back; null for a path the restore created. */
  previous: string | null
  /** Content the restore left behind, which an undo expects to still find; null for a path it removed. */
  restored: string | null
}

/** One file a restore wrote, which a single undo puts back. */
interface UndoEntry {
  /** The file's `display` path, which names it in the undo's result. */
  display: string
  /** Paths the restore wrote, each with the content before it and the content it left. */
  files: UndoFile[]
  /** Durable paths whose acceptance the restore set, put back by an undo. */
  covered: string[]
}

/** The writes one restore left behind, held in memory so its undo can put them back. */
interface UndoBatch {
  /** One record per file the restore wrote, in the order it wrote them. */
  entries: UndoEntry[]
  /** Acceptance each restored path had before the restore, which an undo puts back. */
  accepted: Map<string, number | undefined>
}

/** A served summary with the content sources of its listed files, index-aligned with `summary.files`. */
interface TurnRecord {
  summary: WorkspaceChangesSummary
  sources: FileSources[]
  /** Where each listed file's baseline goes back to on restore, index-aligned with `summary.files`. */
  revert: Revert[]
  /** How this turn changed each listed file, index-aligned with `summary.files`. */
  status: TurnChange[]
}

/** One file of the accumulated list: its two sides, where it is reverted to, and the last record that changed it. */
interface PendingEntry {
  file: WorkspacePendingFile
  sources: FileSources
  revert: Revert
  /** Sequence of the latest record that changed this path, which is what accepting it covers. */
  acceptedThrough: number
  /** Every durable path this lineage was recorded under, so restoring it consumes those records. */
  covered: string[]
}

/** One path during a merge of the records since the last acknowledgement, with its first and latest change. */
interface MergedFile {
  file: WorkspaceChangedFile
  sources: FileSources
  revert: Revert
  first: TurnChange
  latest: TurnChange
  /** Sequence of the latest record that changed the path. */
  seq: number
  /** Every durable path this lineage was recorded under, oldest first. */
  covered: string[]
}

/** Everything one turn accumulates; a new turn gets a new object so queued work for an older turn keeps its own. */
interface TurnState {
  readonly turn: number
  /** The Session directory the turn started in, as the directory service spells it. */
  readonly cwd: string
  /** Canonical paths of that directory, resolved by the turn's baseline; undefined until then. */
  paths: Paths | undefined
  /**
   * The located repository enclosing the turn's directory; `null` means none or no git, so the turn summarizes file-tool
   * captures only; `'failed'` means locating it failed, so the turn records nothing.
   */
  repository: Repository | null | 'failed'
  /** Content of each file-tool-mutated path before the turn's first mutation of it, by canonical absolute path. */
  readonly captures: Map<string, Capture>
  /** Content last observed after a file-tool mutation of each captured path, by canonical absolute path. */
  readonly observed: Map<string, Capture>
  /** Pre-change snapshot and HEAD tree of each tool call whose window is still open, by tool call id. */
  readonly open: Map<string, ToolWindow>
  /** Repository-covered changes accumulated from completed tool calls, keyed by the path holding them now. */
  readonly tracked: Map<string, TrackedChange>
  lastToolResultSeq: number
  /** Log length when the latest record attempt started; `end()` skips a turn already attempted after its last tool result. */
  attemptedAfterSeq: number
  /** Sequence of the latest appended event, or -1. */
  recordedAfterSeq: number
}

function freshState(turn: number, cwd: string): TurnState {
  return {
    turn, cwd, paths: undefined, repository: null, captures: new Map(), observed: new Map(), open: new Map(), tracked: new Map(),
    lastToolResultSeq: -1, attemptedAfterSeq: -1, recordedAfterSeq: -1,
  }
}

/** A listed file with the sources of its two sides, where its baseline goes back to, and how the turn changed it. */
interface Listed {
  revert: Revert
  file: WorkspaceChangedFile
  sources: FileSources
  status: TurnChange
}

/** A snapshot side larger than the byte cap. */
const OVERSIZED = Symbol('oversized')

/**
 * Serializes one Session's recording work: the working-tree snapshots bracketing
 * each tool call, the whole-file capture before each file-tool mutation and the
 * content observed after it, and the appended `workspace/changes` event whose
 * summary and comparisons this recorder keeps. A tool call's window attributes
 * only the changes present between its own pre- and post-call snapshots, so
 * another process's edits while this Session is merely thinking or waiting stay
 * out of the turn's summary; paths a checkout update moved (HEAD moved during
 * the window) are likewise left out. Snapshot objects and captured copies live
 * in a temporary directory owned by the recorder; disposal removes it together
 * with the summaries. Tool execution waits for pending work so a snapshot or
 * capture never races a mutation. A working directory outside any repository,
 * or a Host without git, gets no snapshot; its summary lists the files the file
 * tools changed. {@link moveTo} tells the recorder that the Session works in
 * another directory: tool calls that run afterwards are snapshotted there and
 * list paths relative to it, while the open turn keeps the directory it
 * started in.
 */
export class TurnRecorder {
  private chain: Promise<void> = Promise.resolve()
  /** The open turn; before the first `turn/start` it is an empty placeholder no event can match. */
  private state = freshState(0, '')
  /** Host facts shared by every turn, resolved by the first. */
  private host: Pick<Paths, 'home' | 'temporaryRoots'> | undefined
  /** Located repositories by canonical Session directory, reused across turns; an absent entry keeps retrying each turn. */
  private readonly repositories = new Map<string, Repository>()
  /** Temporary directory holding this Session's snapshot objects, scratch indexes, and captured copies. */
  private scratch: Promise<string> | undefined
  /** Records by the sequence of the event that announced them. */
  private readonly records = new Map<number, TurnRecord>()
  /** Sequence of the latest acknowledged record; earlier records count as reviewed. */
  private ackedSeq = -1
  /** The merged list the latest `pending()` built, which `pendingDiff` and the per-file writes index. */
  private pendingEntries: Array<PendingEntry> = []
  /** Sequence of the latest accepted record per path, so an accepted change stays accepted until a later turn touches the path. */
  private readonly accepted = new Map<string, number>()
  /** The writes of the latest restore, kept so one undo can put them back; undefined once undone or before any restore. */
  private undoBatch: UndoBatch | undefined
  private readonly lifetime = new AbortController()

  constructor(
    private readonly session: Session,
    private cwd: string,
    private readonly env: RecorderEnvironment,
  ) {}

  /**
   * Record that the Session works in another directory from now on. Tool calls
   * that run afterwards use it; the open turn keeps the directory it started in.
   * @param cwd - the Session's directory after the move.
   */
  moveTo(cwd: string): void {
    this.cwd = cwd
  }

  /**
   * Open a turn with fresh per-turn state and queue locating its repository.
   * @param turn - the turn number from `turn/start`.
   */
  start(turn: number): void {
    const cwd = this.cwd
    const state = freshState(turn, cwd)
    this.state = state
    void this.enqueue(async (signal) => {
      try {
        this.host ??= { home: await canonicalPath(homedir()), temporaryRoots: await temporaryRoots() }
        state.paths = { cwd: await realpath(cwd), ...this.host }
        state.repository = await this.locate(state.paths.cwd, signal)
      } catch (error: unknown) {
        // A repository that cannot be located must not be summarized as if the directory had none.
        state.repository = 'failed'
        throw error
      }
    })
  }

  /**
   * Queue the working-tree snapshot before one tool call runs. Tool execution
   * waits for {@link settled}, so the snapshot precedes the call's mutations
   * while changes made before the call stay outside its window.
   * @param turn - the call's turn.
   * @param callId - the tool call id.
   */
  toolStart(turn: number, callId: string): void {
    const state = this.state
    if (turn !== state.turn) return
    void this.enqueue(async (signal) => {
      const repository = state.repository
      if (repository === null || repository === 'failed') return
      const before = await snapshotTree(repository.git, repository.workspace, signal)
      const head = await headTree(repository.git, repository.workspace, signal)
      state.open.set(callId, { before, headBefore: head })
    })
  }

  /**
   * Close one tool call's window: snapshot the working tree again, diff the two
   * snapshots, and keep the changed paths as this turn's own changes.
   * @param turn - the call's turn.
   * @param callId - the tool call id.
   */
  toolEnd(turn: number, callId: string): void {
    const state = this.state
    if (turn !== state.turn) return
    void this.enqueue(async (signal) => {
      const open = state.open.get(callId)
      if (open === undefined) return
      state.open.delete(callId)
      const repository = state.repository
      if (repository === null || repository === 'failed') return
      const after = await snapshotTree(repository.git, repository.workspace, signal)
      const headAfter = await headTree(repository.git, repository.workspace, signal)
      await this.collectWindow(state, repository, open, after, headAfter, signal)
    })
  }

  /**
   * Remember the content a file-tool mutation left at a captured path, so a
   * later cleanup of the path does not turn the edit into a deletion.
   * @param path - absolute process path of the observed target.
   * @param present - whether the observation found a file at the path.
   */
  observed(path: string, present: boolean): void {
    const state = this.state
    void this.enqueue(async () => {
      if (state.paths === undefined) return
      const absolute = await canonicalPath(path)
      if (!state.captures.has(absolute)) return
      if (!present) {
        state.observed.set(absolute, { kind: 'absent' })
        return
      }
      const capture = await captureFile(absolute, join(await this.scratchDir(), 'captures'), this.env.maxFileBytes)
      if (capture !== undefined) state.observed.set(absolute, capture)
    })
  }

  /**
   * Queue the capture of the path a file tool is about to mutate, before the
   * tool runs; only the turn's first mutation of a path captures it. Await
   * {@link settled} afterwards so the tool cannot overtake the capture.
   * @param path - absolute process path of the filesystem provider's resolved mutation target.
   */
  capture(path: string): void {
    const state = this.state
    void this.enqueue(async () => {
      if (state.paths === undefined) return
      const absolute = await canonicalPath(path)
      if (state.captures.has(absolute)) return
      const capture = await captureFile(absolute, join(await this.scratchDir(), 'captures'), this.env.maxFileBytes)
      if (capture !== undefined) state.captures.set(absolute, capture)
    })
  }

  /**
   * Remember a settled tool result, so a record after `turn/end` covers it.
   * @param event - the appended `tool/result` event.
   */
  observe(event: SessionEvent<'tool/result'>): void {
    const state = this.state
    if (event.data.turn === state.turn) state.lastToolResultSeq = event.seq
  }

  /**
   * Record the turn's changes inside the turn, before `turn/end` commits.
   * @param turn - the stopping turn.
   * @returns after the event is appended or the attempt failed.
   */
  stopping(turn: number): Promise<void> {
    const state = this.state
    if (turn !== state.turn) return Promise.resolve()
    return this.enqueue(signal => this.record(state, signal))
  }

  /**
   * Record after `turn/end` unless a record was already attempted after the turn's last tool result.
   * @param turn - the turn number from `turn/end`.
   */
  end(turn: number): void {
    const state = this.state
    if (turn !== state.turn || state.attemptedAfterSeq >= state.lastToolResultSeq) return
    void this.enqueue(signal => this.record(state, signal))
  }

  /** Resolves once every queued snapshot, capture, and record has settled. */
  settled(): Promise<void> {
    return this.chain
  }

  /**
   * The summary announced by one `workspace/changes` event of this Session.
   * @param seq - the event's sequence number.
   * @returns the summary, or undefined for a sequence this recorder did not announce.
   */
  summary(seq: number): WorkspaceChangesSummary | undefined {
    return this.records.get(seq)?.summary
  }

  /**
   * Compare one listed file's contents at turn start and turn end.
   * @param seq - the announcing event's sequence number.
   * @param index - the file's index in the summary's `files`.
   * @param signal - cancels the reads.
   * @returns the comparison, or undefined for an unknown sequence or index, or once disposed.
   * @throws when a read fails while the recorder lives.
   */
  async diff(seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined> {
    const record = this.records.get(seq)
    const file = record?.summary.files[index]
    const sources = record?.sources[index]
    const revert = record?.revert[index]
    if (!record || !file || !sources || !revert) return undefined
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    try {
      return (await this.compare(file, sources, revert, record.summary.cwd, combined)).diff
    } catch (error: unknown) {
      // Disposal removes the temporary directory under a running read; the Session is gone either way.
      if (this.lifetime.signal.aborted) return undefined
      throw error
    }
  }

  /**
   * Write a recorded turn's turn-start content back for the listed files it changed.
   * @param seq - the announcing event's sequence number.
   * @param indexes - indexes in the summary's `files` to restore, or every listed file when omitted.
   * @param options - `force` restores files that changed after the turn ended.
   * @param signal - cancels the writes between files.
   * @returns what each selected file's restore did, or undefined for an unknown sequence, no selected file, or once disposed.
   */
  async restore(
    seq: number, indexes: readonly number[] | undefined, options: { force?: boolean }, signal: AbortSignal,
  ): Promise<WorkspaceRestoreResult | undefined> {
    const record = this.records.get(seq)
    if (record === undefined) return undefined
    const selected = indexes ?? record.summary.files.map((_, index) => index)
    if (selected.length === 0) return undefined
    let outcome: WorkspaceRestoreResult | undefined
    // Restoring waits for queued snapshots and captures, and a record never overtakes a restore.
    await this.enqueue(async (lifetime) => {
      const combined = AbortSignal.any([signal, lifetime])
      const batch: UndoBatch = { entries: [], accepted: new Map() }
      outcome = { restored: [], kept: [], unsupported: [] }
      try {
        for (const index of selected) {
          const file = record.summary.files[index]
          const sources = record.sources[index]
          const revert = record.revert[index]
          if (file === undefined || sources === undefined || revert === undefined) continue
          await this.restoreOne({ file, sources, revert, covered: [] }, options, combined, outcome, batch.entries)
        }
      } finally {
        if (batch.entries.length > 0) this.undoBatch = batch
      }
    })
    return outcome
  }

  /**
   * The Session's un-acknowledged changes, merged by path across every turn recorded since the last acknowledgement.
   * @returns the accumulated changes, or undefined when nothing is pending and no restore is undoable.
   */
  pending(): WorkspacePendingChanges | undefined {
    const entries = [...this.records.entries()].filter(([seq]) => seq > this.ackedSeq).sort((a, b) => a[0] - b[0])
    const merged = new Map<string, MergedFile>()
    const turns: number[] = []
    for (const [seq, record] of entries) {
      turns.push(record.summary.turn)
      record.summary.files.forEach((file, index) => {
        const sources = record.sources[index]
        const revert = record.revert[index]
        if (sources === undefined || revert === undefined) return
        // An accepted path stays accepted until a later turn changes it again.
        if (seq <= (this.accepted.get(file.path) ?? -1)) return
        const status = record.status[index] ?? 'modified'
        const renamedFrom = revert.baseline === revert.current ? undefined : revert.baseline
        // A rename continues the lineage recorded at its old path, whose entry moves to the path that holds it now.
        const base = renamedFrom === undefined ? merged.get(revert.current) : merged.get(renamedFrom)
        if (base === undefined) {
          merged.set(revert.current, { file, sources, revert, first: status, latest: status, seq, covered: [file.path] })
          return
        }
        if (renamedFrom !== undefined) merged.delete(renamedFrom)
        // The earliest sighting keeps its baseline; the latest recorded side is what the file holds now.
        merged.set(revert.current, renamedFrom === undefined
          ? { ...base, sources: mergeSides(base.sources, sources), latest: status, seq }
          : {
            file,
            sources: mergeSides(base.sources, sources),
            revert: { current: revert.current, baseline: base.revert.baseline },
            first: base.first,
            latest: status,
            seq,
            covered: [...base.covered, file.path],
          })
      })
    }
    const kept: PendingEntry[] = []
    for (const entry of merged.values()) {
      // A file the window created and then removed is not a change the reader can act on.
      const status = netChange(entry.first, entry.latest)
      if (status === undefined) continue
      kept.push({
        file: { path: entry.file.path, display: entry.file.display, status },
        sources: entry.sources,
        revert: entry.revert,
        acceptedThrough: entry.seq,
        covered: entry.covered,
      })
    }
    this.pendingEntries = kept.sort((a, b) => compareDisplay(a.file, b.file))
    // Every remaining change was accepted or restored; a restore that is still undoable keeps serving the payload.
    if (this.pendingEntries.length === 0 && this.undoBatch === undefined) return undefined
    return {
      turns,
      files: this.pendingEntries.map(entry => entry.file),
      ...this.undoBatch === undefined
        ? {}
        : { undo: { available: true as const, files: this.undoBatch.entries.map(entry => entry.display) } },
    }
  }

  /**
   * Accept accumulated changes so they leave the pending list without touching the files.
   * @param paths - `display` paths to accept, or every pending file when omitted.
   * @returns how many files left the list.
   */
  acceptPending(paths?: readonly string[]): number {
    void this.pending()
    const selected = paths === undefined ? this.pendingEntries : this.pendingEntries.filter(entry => paths.includes(entry.file.display))
    for (const entry of selected) {
      // A renamed lineage was recorded under each path it passed through, so accepting covers them all.
      for (const path of entry.covered) this.accepted.set(path, entry.acceptedThrough)
    }
    this.pendingEntries = this.pendingEntries.filter(entry => !selected.includes(entry))
    return selected.length
  }

  /**
   * Write the accumulated turn-start content back for pending files.
   * @param indexes - indexes in the pending list to restore, or every pending file when omitted.
   * @param options - `force` restores files that changed after their last turn ended.
   * @param signal - cancels the writes between files.
   * @returns what each selected file's restore did, or undefined while nothing is pending.
   */
  async restorePending(
    indexes: readonly number[] | undefined, options: { force?: boolean }, signal: AbortSignal,
  ): Promise<WorkspaceRestoreResult | undefined> {
    if (this.pending() === undefined) return undefined
    const selected = indexes === undefined
      ? [...this.pendingEntries]
      : indexes.flatMap(index => this.pendingEntries[index] ?? [])
    if (selected.length === 0) return undefined
    let outcome: WorkspaceRestoreResult | undefined
    // A restore waits for queued snapshots and captures, and a record never overtakes it.
    await this.enqueue(async (lifetime) => {
      const combined = AbortSignal.any([signal, lifetime])
      const batch: UndoBatch = { entries: [], accepted: new Map() }
      outcome = { restored: [], kept: [], unsupported: [] }
      try {
        for (const entry of selected) await this.restoreOne(entry, options, combined, outcome, batch.entries)
        // A restored file's change is consumed: its content is the window's baseline again.
        const restored = new Set(selected.filter(entry => outcome?.restored.includes(entry.file.display)))
        for (const entry of restored) {
          // A renamed lineage was recorded under each path it passed through, so accepting covers them all.
          for (const path of entry.covered) {
            batch.accepted.set(path, this.accepted.get(path))
            this.accepted.set(path, entry.acceptedThrough)
          }
        }
        this.pendingEntries = this.pendingEntries.filter(entry => !restored.has(entry))
      } finally {
        if (batch.entries.length > 0) this.undoBatch = batch
      }
    })
    return outcome
  }

  /**
   * Put back what the Session's latest restore overwrote: a path the restore
   * created is removed again, one it rewrote gets its previous content, and a
   * rename is put back on both ends.
   * @param signal - cancels the writes between files.
   * @returns what each restored file's undo did, or undefined when no restore of this Session is undoable.
   */
  async undoRestore(signal: AbortSignal): Promise<WorkspaceRestoreResult | undefined> {
    if (this.undoBatch === undefined) return undefined
    let outcome: WorkspaceRestoreResult | undefined
    // The undo queues behind snapshots, captures, and restores, and a record never overtakes it.
    await this.enqueue(async (lifetime) => {
      const batch = this.undoBatch
      // One undo per restore: the batch is consumed even when some of its files are kept.
      this.undoBatch = undefined
      if (batch === undefined) return
      const combined = AbortSignal.any([signal, lifetime])
      outcome = { restored: [], kept: [], unsupported: [] }
      for (const entry of batch.entries) await this.undoOne(entry, batch.accepted, combined, outcome)
    })
    return outcome
  }

  /**
   * Compare one file of {@link pending} from its earliest un-acknowledged turn-start content to its latest recorded content.
   * @param index - the file's index in the pending list.
   * @param signal - cancels the reads.
   * @returns the comparison, or undefined when no pending file has that index.
   */
  async pendingDiff(index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined> {
    const entry = this.pendingEntries[index]
    if (entry === undefined) return undefined
    const { path, display } = entry.file
    if (entry.sources.refusal !== undefined) return { kind: entry.sources.refusal, path, display }
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    try {
      const [before, after] = await Promise.all([
        this.readSide(entry.sources.before, combined), this.readSide(entry.sources.after, combined),
      ])
      if (before === OVERSIZED || after === OVERSIZED) return { kind: 'oversized', path, display }
      const { hunks, coarse } = compareText(before, after, this.env.diffTimeoutMs)
      return { kind: 'text', path, display, before: before !== null, after: after !== null, hunks, coarse }
    } catch (error: unknown) {
      if (this.lifetime.signal.aborted) return undefined
      throw error
    }
  }

  /**
   * Mark every recorded turn as reviewed.
   * @returns true when a recorded turn was still un-acknowledged.
   */
  acknowledge(): boolean {
    const latest = Math.max(-1, ...this.records.keys())
    if (latest <= this.ackedSeq) return false
    this.ackedSeq = latest
    this.pendingEntries = []
    return true
  }

  /**
   * Abort queued work, forget every record and the undo batch it could reverse, and remove the temporary directory.
   * @returns once the temporary directory is gone.
   */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.records.clear()
    this.undoBatch = undefined
    await this.chain
    if (this.scratch !== undefined) await rm(await this.scratch, { recursive: true, force: true })
  }

  private enqueue(task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const run = this.chain.then(async () => {
      if (this.lifetime.signal.aborted) return
      try {
        await task(this.lifetime.signal)
      } catch (error: unknown) {
        this.warnUnlessDisposed(error)
      }
    })
    this.chain = run
    return run
  }

  /** A failure after disposal is expected cancellation and stays silent. */
  private warnUnlessDisposed(error: unknown): void {
    if (!this.lifetime.signal.aborted) this.env.warn(`workspace-changes: ${String(error)}`)
  }

  /** This Session's temporary directory, created on first use. */
  private scratchDir(): Promise<string> {
    this.scratch ??= mkdtemp(join(this.env.tempRoot, 'dsh-workspace-changes-'))
    return this.scratch
  }

  /** The repository enclosing one Session directory, located once per directory; null keeps retrying each turn. */
  private async locate(cwd: string, signal: AbortSignal): Promise<Repository | null> {
    const located = this.repositories.get(cwd)
    if (located !== undefined) return located
    const git = await this.env.git
    if (git === null) return null
    const workspace = await locateGitWorkspace(git, cwd, () => this.scratchDir(), signal)
    if (workspace === null) return null
    const repository = { git, workspace }
    this.repositories.set(cwd, repository)
    return repository
  }

  /** One side's text, null for an absent file, or {@link OVERSIZED} for a snapshot side beyond the byte cap. */
  private async readSide(source: ContentSource, signal: AbortSignal): Promise<string | null | typeof OVERSIZED> {
    switch (source.kind) {
      case 'absent': return null
      case 'file': return readFile(source.file, { encoding: 'utf8', signal })
      case 'snapshot': {
        const { git, workspace } = source.repository
        const blob = await treeBlob(git, workspace, source.tree, source.path, signal)
        if (blob === null) return null
        if (blob.size > this.env.maxFileBytes) return OVERSIZED
        return blobText(git, workspace, blob.oid, this.env.maxFileBytes, signal)
      }
    }
  }

  /**
   * Write back one stored file's baseline, recording the outcome under
   * restored, kept, or unsupported. A rename puts the baseline back at its old
   * path and removes the path the turn left behind, unless that old path holds
   * another turn's content by now. Every write is appended to `batch`, so one
   * undo can put it back.
   */
  private async restoreOne(
    entry: { file: { display: string }; sources: FileSources; revert: Revert; covered: readonly string[] },
    options: { force?: boolean }, combined: AbortSignal, outcome: WorkspaceRestoreResult, batch: UndoEntry[],
  ): Promise<void> {
    const { file, sources, revert } = entry
    if (sources.refusal !== undefined) {
      outcome.unsupported.push(file.display)
      return
    }
    try {
      const [current, after] = await Promise.all([this.readCurrent(revert.current), this.readSide(sources.after, combined)])
      if (current === OVERSIZED || after === OVERSIZED) {
        outcome.unsupported.push(file.display)
        return
      }
      // A file whose content is not what the window left behind was edited since; it is kept by default.
      if (current !== after && options.force !== true) {
        outcome.kept.push(file.display)
        return
      }
      const before = await this.readSide(sources.before, combined)
      if (before === OVERSIZED) {
        outcome.unsupported.push(file.display)
        return
      }
      const renamed = revert.baseline !== revert.current
      // The old path of a rename holds another turn's file when it exists again; that content is kept, not overwritten.
      const previous = renamed ? await this.readCurrent(revert.baseline) : null
      if (previous === OVERSIZED) {
        outcome.unsupported.push(file.display)
        return
      }
      if (renamed && previous !== null && previous !== before && options.force !== true) {
        outcome.kept.push(file.display)
        return
      }
      // The old path goes back first, so a failed removal never loses the baseline.
      await this.writeBack(revert.baseline, before)
      if (renamed) await rm(revert.current, { force: true })
      outcome.restored.push(file.display)
      batch.push({
        display: file.display,
        files: renamed
          ? [{ absolute: revert.baseline, previous, restored: before }, { absolute: revert.current, previous: current, restored: null }]
          : [{ absolute: revert.current, previous: current, restored: before }],
        covered: [...entry.covered],
      })
    } catch (error: unknown) {
      if (this.lifetime.signal.aborted) throw error
      this.env.warn(`workspace-changes: restoring ${file.display} failed: ${String(error)}`)
      outcome.unsupported.push(file.display)
    }
  }

  /** Put one restored file's previous content back, keeping it when it changed after its restore. */
  private async undoOne(
    entry: UndoEntry, accepted: Map<string, number | undefined>, combined: AbortSignal, outcome: WorkspaceRestoreResult,
  ): Promise<void> {
    try {
      const current = await Promise.all(entry.files.map(file => this.readCurrent(file.absolute)))
      if (current.includes(OVERSIZED)) {
        outcome.unsupported.push(entry.display)
        return
      }
      // A path whose content is no longer what the restore left behind was edited since; it is kept.
      if (current.some((content, index) => content !== entry.files[index]?.restored)) {
        outcome.kept.push(entry.display)
        return
      }
      combined.throwIfAborted()
      for (const file of entry.files) await this.writeBack(file.absolute, file.previous)
      // The change is pending again, so the acceptance its restore set goes back to what it was.
      for (const path of entry.covered) {
        const previous = accepted.get(path)
        if (previous === undefined) this.accepted.delete(path)
        else this.accepted.set(path, previous)
      }
      outcome.restored.push(entry.display)
    } catch (error: unknown) {
      if (this.lifetime.signal.aborted) throw error
      this.env.warn(`workspace-changes: undoing the restore of ${entry.display} failed: ${String(error)}`)
      outcome.unsupported.push(entry.display)
    }
  }

  /** Put one side's content at a path: write it, or remove the path when that side is absent. */
  private async writeBack(absolute: string, content: string | null): Promise<void> {
    if (content === null) await rm(absolute, { force: true })
    else await writeFile(absolute, content, 'utf8')
  }

  /** The current content of one path, null for an absent file, or {@link OVERSIZED} for anything but a small regular file. */
  private async readCurrent(absolute: string): Promise<string | null | typeof OVERSIZED> {
    try {
      const stats = await stat(absolute)
      if (!stats.isFile() || stats.size > this.env.maxFileBytes) return OVERSIZED
      return await readFile(absolute, 'utf8')
    } catch (error: unknown) {
      if ((error as { code?: unknown }).code === 'ENOENT') return null
      throw error
    }
  }

  private async compare(file: WorkspaceChangedFile, sources: FileSources, revert: Revert, cwd: string, signal: AbortSignal): Promise<{
    diff: WorkspaceFileDiff
    text?: string
    added?: number
  }> {
    const { path, display } = file
    if (sources.refusal !== undefined) return { diff: { kind: sources.refusal, path, display } }
    const [before, after] = await Promise.all([this.readSide(sources.before, signal), this.readSide(sources.after, signal)])
    if (before === OVERSIZED || after === OVERSIZED) return { diff: { kind: 'oversized', path, display } }
    if (before?.includes('\0') || after?.includes('\0')) return { diff: { kind: 'binary', path, display } }
    const { hunks, coarse, added } = compareText(before, after, this.env.diffTimeoutMs)
    const previousPath = revert.current !== revert.baseline ? durablePathOf(revert.baseline, cwd) : undefined
    return {
      diff: { kind: 'text', path, display, before: before !== null, after: after !== null, hunks, coarse, ...previousPath && { previousPath } },
      ...after !== null && { text: after }, added,
    }
  }

  /** Keep file text off the log. Only complete comparisons inside the turn directory can supply line checks. */
  private async evidence(kept: Listed[], summary: WorkspaceChangesSummary, signal: AbortSignal) {
    const rows: [number, number, string][] = []
    const root = this.env.historyRoot
    const previews = root ? kept.map(() => 'not-saved') : undefined
    const failed = (index: number, error: unknown) => {
      signal.throwIfAborted()
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (previews && (code === 'EACCES' || code === 'EPERM')) previews[index] = 'save-denied'
      if (previews && (code === 'ENOSPC' || code === 'EDQUOT')) previews[index] = 'disk-full'
      this.warnUnlessDisposed(error)
    }
    // Bound the number of line hashes independently of saved comparisons.
    const limit = 768
    for (const [index, { file, sources, revert }] of kept.entries()) {
      const check = file.added > 0 && file.added <= limit - rows.length && isInside(summary.cwd, revert.current)
      if (!root && !check) continue
      try {
        const { diff, text: after, added } = await this.compare(file, sources, revert, summary.cwd, signal)
        if (root && previews) {
          try {
            previews[index] = diff.kind === 'text' ? await saveHistory(root, this.session.id, summary, index, diff, signal) : diff.kind
          } catch (error) {
            failed(index, error)
          }
        }
        if (!check || diff.kind !== 'text' || diff.coarse || after === undefined || added === undefined || added > limit - rows.length) continue
        const unique = new Set<string>()
        const duplicates = new Set<string>()
        for (const text of after.split('\n')) {
          if (unique.has(text)) duplicates.add(text)
          unique.add(text)
        }
        for (const hunk of diff.hunks) {
          let line = hunk.newStart
          for (const row of hunk.lines) {
            if (row.startsWith('-')) continue
            const text = row.slice(1)
            if (row.startsWith('+') && text.trim() && !text.includes('\uFFFD') && !duplicates.has(text)) {
              const digest = createHash('sha256').update(JSON.stringify([file.path, line, text])).digest('base64url')
              rows.push([index, line, digest])
            }
            line++
          }
        }
      } catch (error: unknown) {
        failed(index, error)
      }
    }
    return { ...rows.length && { additions: rows }, ...previews && { previews } }
  }

  private async record(state: TurnState, signal: AbortSignal): Promise<void> {
    const { paths } = state
    const repository = state.repository
    if (paths === undefined || repository === 'failed' || state.lastToolResultSeq < 0) return
    state.attemptedAfterSeq = state.lastToolResultSeq
    if (repository !== null && state.open.size > 0) {
      const after = await snapshotTree(repository.git, repository.workspace, signal)
      const headAfter = await headTree(repository.git, repository.workspace, signal)
      for (const [callId, open] of [...state.open]) {
        state.open.delete(callId)
        await this.collectWindow(state, repository, open, after, headAfter, signal)
      }
    }
    // Without a snapshot the working directory itself bounds the workspace.
    const root = repository !== null ? repository.workspace.root : paths.cwd
    const listed = new Map<string, Listed>()
    let snapshot: WorkspaceChangesSummary['snapshot']
    if (repository !== null && state.tracked.size > 0) {
      const trees = await this.buildTrees(state, repository, signal)
      if (trees !== undefined) {
        snapshot = trees
        const changes = await diffChanges(repository.git, repository.workspace, trees.before, trees.after, signal)
        for (const entry of await diffTrees(repository.git, repository.workspace, trees.before, trees.after, signal)) {
          const absolute = resolve(root, entry.path)
          // A rename's baseline lives at its old path, which is where a restore puts it back.
          const restorePath = entry.oldPath === undefined ? absolute : resolve(root, entry.oldPath)
          listed.set(absolute, {
            revert: { current: absolute, baseline: restorePath },
            status: entry.oldPath === undefined ? changes.get(entry.path) ?? 'modified' : 'moved',
            file: changedFile(paths, root, absolute, entry),
            sources: entry.binary ? { refusal: 'binary' } : {
              before: { kind: 'snapshot', repository, tree: trees.before, path: entry.oldPath ?? entry.path },
              after: { kind: 'snapshot', repository, tree: trees.after, path: entry.path },
            },
          })
        }
      }
    }
    // Captured paths the snapshots do not cover are compared from their copies.
    const captured = [...state.captures.keys()].filter(absolute => !listed.has(absolute))
    const workTreePath = (absolute: string): string => toPosix(relative(root, absolute))
    let inWorkspace = captured.filter(absolute => isInside(root, absolute))
    if (repository !== null && inWorkspace.length > 0) {
      // Nested repositories and submodules are gitlinks: their contents never enter the summary.
      const gitlinks = await gitlinkPaths(repository.git, repository.workspace, signal)
      inWorkspace = inWorkspace.filter(absolute => ![...gitlinks].some(link => isInside(resolve(root, link), absolute)))
    }
    // A snapshot covers every workspace file except the ignored ones; without one, every file-tool edit counts.
    const uncoveredInWorkspace = repository === null
      ? new Set(inWorkspace.map(workTreePath))
      : await ignoredPaths(repository.git, repository.workspace, inWorkspace.map(workTreePath), signal)
    for (const absolute of captured) {
      // Outside the workspace, scratch files under a temporary root stay out.
      const uncovered = isInside(root, absolute)
        ? uncoveredInWorkspace.has(workTreePath(absolute))
        : !isTemporaryPath(absolute, paths.temporaryRoots)
      if (!uncovered) continue
      const before = state.captures.get(absolute) as Capture
      const current = await captureFile(absolute, join(await this.scratchDir(), 'captures'), this.env.maxFileBytes)
      if (current === undefined) continue
      // A path gone at record time keeps the content the turn's last file-tool mutation left, so a later
      // cleanup of a worktree or branch does not turn this turn's edit into a deletion.
      const after = current.kind === 'absent' ? state.observed.get(absolute) ?? current : current
      if (sameCapture(before, after)) continue
      listed.set(absolute, await this.compared(paths, root, absolute, before, after))
    }
    const sorted = [...listed.values()].sort((a, b) => compareDisplay(a.file, b.file))
    // An empty list after an earlier in-turn record supersedes that record.
    if (sorted.length === 0 && state.recordedAfterSeq < 0) return
    const kept = sorted.slice(0, this.env.maxFiles)
    const summary: WorkspaceChangesSummary = {
      turn: state.turn,
      cwd: state.cwd,
      files: kept.map(entry => entry.file),
      total: sorted.length,
      added: sorted.reduce((sum, entry) => sum + entry.file.added, 0),
      deleted: sorted.reduce((sum, entry) => sum + entry.file.deleted, 0),
      ...snapshot === undefined ? {} : { snapshot },
    }
    // The event carries the summary, minus snapshot ids that address this Session's temporary directory: readers
    // rebuild the card from the log, so it outlives this Host process.
    const { snapshot: _snapshot, ...durable } = summary
    const evidence = await this.evidence(kept, durable, signal)
    signal.throwIfAborted()
    const event = this.session.append('workspace/changes', {
      turn: state.turn, summary: durable, ...evidence,
    })
    this.records.set(event.seq, {
      summary,
      sources: kept.map(entry => entry.sources),
      revert: kept.map(entry => entry.revert),
      status: kept.map(entry => entry.status),
    })
    state.recordedAfterSeq = event.seq
  }

  /**
   * Fold one tool call's working-tree diff into the turn's tracked changes. A
   * path whose window change only reflects HEAD moving (a pull, merge, or
   * checkout another process ran) stays out unless it also holds local work
   * before or after the window.
   */
  private async collectWindow(
    state: TurnState, repository: Repository, open: ToolWindow, after: string, headAfter: string | undefined, signal: AbortSignal,
  ): Promise<void> {
    if (open.before === after) return
    const entries = await diffTrees(repository.git, repository.workspace, open.before, after, signal)
    if (entries.length === 0) return
    const changes = await diffChanges(repository.git, repository.workspace, open.before, after, signal)
    const updates = await this.repositoryUpdatePaths(repository, open, after, headAfter, signal)
    for (const entry of entries) {
      const from = entry.oldPath ?? entry.path
      if (updates !== undefined && (updates.has(from) || updates.has(entry.path))) continue
      const status: TreeChange | 'modified' = entry.oldPath === undefined ? changes.get(entry.path) ?? 'modified' : 'moved'
      this.trackEntry(state, entry, open.before, after, status, from)
    }
  }

  /** Record or extend one path lineage from a tool-call window's change entry. */
  private trackEntry(
    state: TurnState, entry: NumstatEntry, before: string, after: string, status: TreeChange | 'modified', from: string,
  ): void {
    const firstPresent = status !== 'added'
    const lastPresent = status !== 'deleted'
    if (entry.oldPath !== undefined) {
      const existing = state.tracked.get(from)
      const target = state.tracked.get(entry.path)
      if (existing !== undefined) state.tracked.delete(from)
      if (target !== undefined && target !== existing) state.tracked.delete(entry.path)
      const origin = existing ?? target
      state.tracked.set(entry.path, origin === undefined
        ? { firstPath: from, firstTree: before, firstPresent, path: entry.path, lastTree: after, lastPresent }
        : {
          firstPath: origin.firstPath, firstTree: origin.firstTree, firstPresent: origin.firstPresent,
          path: entry.path, lastTree: after, lastPresent,
        })
      return
    }
    const existing = state.tracked.get(entry.path)
    state.tracked.set(entry.path, existing === undefined
      ? { firstPath: entry.path, firstTree: before, firstPresent, path: entry.path, lastTree: after, lastPresent }
      : { ...existing, lastTree: after, lastPresent })
  }

  /**
   * Paths changed between a window's two snapshots whose whole change is the
   * checkout's HEAD moving: repository updates rather than this turn's edits.
   * A path also modified locally before or after the window stays attributed.
   */
  private async repositoryUpdatePaths(
    repository: Repository, open: ToolWindow, after: string, headAfter: string | undefined, signal: AbortSignal,
  ): Promise<Set<string> | undefined> {
    if (open.headBefore === undefined || headAfter === undefined || open.headBefore === headAfter) return undefined
    const moved = await diffTrees(repository.git, repository.workspace, open.headBefore, headAfter, signal)
    const paths = new Set<string>()
    for (const entry of moved) {
      paths.add(entry.path)
      if (entry.oldPath !== undefined) paths.add(entry.oldPath)
    }
    if (paths.size === 0) return undefined
    const [localBefore, localAfter] = await Promise.all([
      diffTrees(repository.git, repository.workspace, open.headBefore, open.before, signal),
      diffTrees(repository.git, repository.workspace, headAfter, after, signal),
    ])
    const local = new Set<string>()
    for (const entry of [...localBefore, ...localAfter]) {
      local.add(entry.path)
      if (entry.oldPath !== undefined) local.add(entry.oldPath)
    }
    for (const path of local) paths.delete(path)
    return paths
  }

  /**
   * Write the synthetic before and after trees holding exactly the tracked
   * lineages' first and latest contents, so one diff reports the net turn
   * changes with git's own rename detection and line counts.
   */
  private async buildTrees(
    state: TurnState, repository: Repository, signal: AbortSignal,
  ): Promise<{ before: string; after: string } | undefined> {
    if (state.tracked.size === 0) return undefined
    const beforeNeeds = new Map<string, string[]>()
    const afterNeeds = new Map<string, string[]>()
    const addNeed = (needs: Map<string, string[]>, tree: string, path: string): void => {
      const paths = needs.get(tree)
      if (paths === undefined) needs.set(tree, [path])
      else paths.push(path)
    }
    for (const lineage of state.tracked.values()) {
      if (lineage.firstPresent) addNeed(beforeNeeds, lineage.firstTree, lineage.firstPath)
      if (lineage.lastPresent) addNeed(afterNeeds, lineage.lastTree, lineage.path)
    }
    const beforeEntries = await this.entriesFor(repository, beforeNeeds, signal)
    const afterEntries = await this.entriesFor(repository, afterNeeds, signal)
    const before: IndexEntry[] = []
    const after: IndexEntry[] = []
    for (const lineage of state.tracked.values()) {
      if (lineage.firstPresent) {
        const entry = beforeEntries.get(`${lineage.firstTree}:${lineage.firstPath}`)
        if (entry !== undefined) before.push({ ...entry, path: lineage.firstPath })
      }
      if (lineage.lastPresent) {
        const entry = afterEntries.get(`${lineage.lastTree}:${lineage.path}`)
        if (entry !== undefined) after.push({ ...entry, path: lineage.path })
      }
    }
    const directory = await mkdtemp(join(await this.scratchDir(), 'trees-'))
    try {
      const beforeTree = await writeEntryTree(repository.git, repository.workspace, before, join(directory, 'before'), signal)
      const afterTree = await writeEntryTree(repository.git, repository.workspace, after, join(directory, 'after'), signal)
      return { before: beforeTree, after: afterTree }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  /** Read the tree entries needed for the synthetic trees, grouped by source tree. */
  private async entriesFor(
    repository: Repository, needs: Map<string, string[]>, signal: AbortSignal,
  ): Promise<Map<string, { mode: string; type: string; oid: string }>> {
    const found = new Map<string, { mode: string; type: string; oid: string }>()
    for (const [tree, paths] of needs) {
      const entries = await treeEntries(repository.git, repository.workspace, tree, paths, signal)
      for (const [path, entry] of entries) found.set(`${tree}:${path}`, entry)
    }
    return found
  }

  /**
   * The listing of a captured pair: an oversized side lists the file without
   * counts and refuses its comparison, a binary side likewise, and two text
   * sides carry the counts of their line comparison.
   */
  private async compared(paths: Paths, root: string, absolute: string, before: Capture, after: Capture): Promise<Listed> {
    const status: TurnChange = before.kind === 'absent' ? 'added' : after.kind === 'absent' ? 'deleted' : 'modified'
    const list = (counts: Counts, sources: FileSources): Listed =>
      ({ revert: { current: absolute, baseline: absolute }, status, file: changedFile(paths, root, absolute, counts), sources })
    if (before.kind === 'oversized' || after.kind === 'oversized') {
      return list({ added: 0, deleted: 0, binary: false, oversized: true }, { refusal: 'oversized' })
    }
    if (isBinary(before) || isBinary(after)) return list({ added: 0, deleted: 0, binary: true }, { refusal: 'binary' })
    const text = async (side: typeof before): Promise<string | null> => side.kind === 'file' ? readFile(side.file, 'utf8') : null
    const { added, deleted } = compareText(await text(before), await text(after), this.env.diffTimeoutMs)
    return list({ added, deleted, binary: false }, { before, after })
  }
}

/** Whether a captured side holds binary content. */
function isBinary(capture: Capture): boolean {
  return capture.kind === 'file' && capture.binary
}

/** The two sides of one path across a merge: the earliest baseline is kept and the latest recorded side taken. */
function mergeSides(previous: FileSources, next: FileSources): FileSources {
  if (previous.refusal !== undefined || next.refusal !== undefined) return { refusal: previous.refusal ?? next.refusal ?? 'binary' }
  return { before: previous.before, after: next.after }
}

/** How a path changed across the accumulated window, or undefined when its changes cancel out. */
function netChange(first: TurnChange, latest: TurnChange): TurnChange | undefined {
  if (first === 'added') return latest === 'deleted' ? undefined : 'added'
  if (latest === 'deleted') return 'deleted'
  return first === 'moved' || latest === 'moved' ? 'moved' : 'modified'
}

interface Counts { added: number; deleted: number; binary: boolean; oversized?: boolean }

function changedFile({ cwd, home }: Paths, root: string, absolute: string, counts: Counts): WorkspaceChangedFile {
  return {
    path: durablePathOf(absolute, cwd),
    display: displayPathOf(absolute, cwd, root, home),
    added: counts.added,
    deleted: counts.deleted,
    ...counts.binary ? { binary: true as const } : {},
    ...counts.oversized === true ? { oversized: true as const } : {},
  }
}
