/** Validate workspace-change records that cross the Host routes and address their summary, comparison, and native-open actions. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  WorkspaceChangedFile, WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff, WorkspacePendingChanges, WorkspacePendingFile,
} from '@deepseek-ai/dsh-workspace-changes/types'

/** Authenticated GET route serving one announced change summary while its Session lives. */
export const CHANGED_FILES_PATH = '/api/changes.summary'

/** Authenticated GET route serving one listed file's turn-start and turn-end comparison while its Session lives. */
export const CHANGES_DIFF_PATH = '/api/changes.diff'

/** Authenticated POST route for opening a changed file on the Host desktop. */
export const CHANGES_OPEN_PATH = '/api/changes.open'

/** Authenticated GET route serving a Session's accumulated un-acknowledged changes. */
export const PENDING_CHANGES_PATH = '/api/changes.pending'

/** Authenticated GET route serving one pending file's accumulated comparison. */
export const PENDING_DIFF_PATH = '/api/changes.pending.diff'

/** Authenticated POST route marking a Session's pending changes reviewed. */
export const PENDING_ACKNOWLEDGE_PATH = '/api/changes.acknowledge'

/** Authenticated POST route accepting named pending files without touching them. */
export const PENDING_ACCEPT_PATH = '/api/changes.pending.accept'

/** Authenticated POST route writing pending files' turn-start content back. */
export const PENDING_RESTORE_PATH = '/api/changes.pending.restore'

/** Authenticated POST route undoing the last restore, writing the files it replaced back. */
export const PENDING_UNDO_PATH = '/api/changes.pending.undo'

/**
 * Browser-relative form of {@link CHANGED_FILES_PATH}; see
 * scripts/verify-client-route-resolution.ts.
 */
export const CHANGED_FILES_ROUTE = CHANGED_FILES_PATH.slice(1)

/** Browser-relative form of {@link CHANGES_DIFF_PATH}. */
export const CHANGES_DIFF_ROUTE = CHANGES_DIFF_PATH.slice(1)

/** Browser-relative form of {@link CHANGES_OPEN_PATH}. */
export const CHANGES_OPEN_ROUTE = CHANGES_OPEN_PATH.slice(1)

/** Browser-relative form of {@link PENDING_CHANGES_PATH}. */
export const PENDING_CHANGES_ROUTE = PENDING_CHANGES_PATH.slice(1)

/** Browser-relative form of {@link PENDING_DIFF_PATH}. */
export const PENDING_DIFF_ROUTE = PENDING_DIFF_PATH.slice(1)

/** Browser-relative form of {@link PENDING_ACKNOWLEDGE_PATH}. */
export const PENDING_ACKNOWLEDGE_ROUTE = PENDING_ACKNOWLEDGE_PATH.slice(1)

/** Browser-relative form of {@link PENDING_ACCEPT_PATH}. */
export const PENDING_ACCEPT_ROUTE = PENDING_ACCEPT_PATH.slice(1)

/** Browser-relative form of {@link PENDING_RESTORE_PATH}. */
export const PENDING_RESTORE_ROUTE = PENDING_RESTORE_PATH.slice(1)

/** Browser-relative form of {@link PENDING_UNDO_PATH}. */
export const PENDING_UNDO_ROUTE = PENDING_UNDO_PATH.slice(1)

/** Resource-address prefix of a turn's review tab in the right Sidebar. */
export const CHANGES_REVIEW_ADDRESS = 'dsh-resource://changes-review/session/'

/**
 * The summary fields the route serves; the Host keeps the snapshot ids to itself. `cwd` is the directory the
 * turn started in, which the listed paths are relative to; the Session may work elsewhere by the time it is read.
 */
export type ChangesSummary = Pick<WorkspaceChangesSummary, 'turn' | 'cwd' | 'files' | 'total' | 'added' | 'deleted'> & {
  /** Recorded candidate line numbers by file index when the original snapshots are gone. */
  recordedLines?: number[][]
}

const unavailableReasons = [
  'summary-only', 'not-saved', 'save-denied', 'disk-full', 'missing', 'invalid', 'denied', 'read-failed', 'session', 'event', 'index',
] as const

/** The comparison of one listed file or the reason the Host cannot supply it. */
export type ChangesDiff = WorkspaceFileDiff | { kind: 'unavailable'; reason: typeof unavailableReasons[number] }

/** Shared bound for line checks and rendered comparisons. */
export const REVIEW_LINE_LIMIT = 5000

/**
 * Index additions for line checks within the review limit.
 * @param diff - the recorded turn comparison.
 * @returns Added lines by turn-end number, or no candidates for an incomplete or reconstructed comparison.
 */
export function recordedAdditions(diff: ChangesDiff): Map<number, string> {
  const additions = new Map<number, string>()
  if (diff.kind !== 'text' || diff.recovered || diff.coarse || !diff.after) return additions
  let remaining = REVIEW_LINE_LIMIT
  for (const hunk of diff.hunks) {
    remaining -= hunk.lines.length
    if (remaining < 0) return new Map()
    let line = hunk.newStart
    for (const row of hunk.lines) {
      if (row.startsWith('+')) additions.set(line, row.slice(1))
      if (!row.startsWith('-')) line++
    }
  }
  return additions
}

/** A validated `workspace/changes` payload: its turn, and the summary it may carry. */
export interface ChangesEvent {
  readonly turn: number
  /** The summary persisted with the event, which keeps the card readable once this Host stops serving it. */
  readonly summary?: ChangesSummary
}

/** Coordinates of one turn's review: the viewed Session, the announcing event, and the turn it summarized. */
export interface ChangesReviewCoordinates {
  sessionId: SessionId
  seq: number
  /** The summarized turn, carried for the tab title. */
  turn: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate one changed-file record read from the summary route.
 * @param value - decoded JSON.
 * @returns whether the record carries a path, a display path, and line counts.
 */
export function isChangedFile(value: unknown): value is WorkspaceChangedFile {
  if (!isRecord(value)) return false
  const { path, display, added, deleted, binary, oversized } = value
  return typeof path === 'string' && path.length > 0 && typeof display === 'string' && display.length > 0
    && Number.isSafeInteger(added) && Number.isSafeInteger(deleted)
    && (binary === undefined || binary === true) && (oversized === undefined || oversized === true)
}

/**
 * Validate a summary read from the summary route.
 * @param value - decoded JSON.
 * @returns whether the value identifies a turn, its directory, a complete file list, the total count, and the line totals.
 */
export function isChangesSummary(value: unknown): value is ChangesSummary {
  if (!isRecord(value)) return false
  const { turn, cwd, files, total, added, deleted } = value
  return Number.isSafeInteger(turn) && (turn as number) >= 1 && typeof cwd === 'string' && Number.isSafeInteger(total)
    && Number.isSafeInteger(added) && Number.isSafeInteger(deleted)
    && Array.isArray(files) && files.every(isChangedFile)
    && (value.recordedLines === undefined || (Array.isArray(value.recordedLines) && value.recordedLines.length === files.length
      && value.recordedLines.every(lines => Array.isArray(lines) && lines.every(line => Number.isSafeInteger(line) && line > 0))))
}

function isHunk(value: unknown): value is WorkspaceDiffHunk {
  if (!isRecord(value)) return false
  const { oldStart, oldLines, newStart, newLines, lines } = value
  return [oldStart, oldLines, newStart, newLines].every(field => Number.isSafeInteger(field) && (field as number) >= 0)
    && Array.isArray(lines) && lines.every(line => typeof line === 'string' && /^[+ -]/.test(line))
}

/**
 * Validate a comparison read from the comparison route.
 * @param value - decoded JSON.
 * @returns whether the value carries a text comparison, a binary or size result, or a known reason for its absence.
 */
export function isChangesDiff(value: unknown): value is ChangesDiff {
  if (!isRecord(value)) return false
  const { kind, path, display } = value
  if (kind === 'unavailable') return unavailableReasons.some(reason => reason === value.reason)
  if (typeof path !== 'string' || path.length === 0 || typeof display !== 'string' || display.length === 0) return false
  if (kind === 'binary' || kind === 'oversized') return true
  if (kind !== 'text') return false
  const { before, after, hunks, coarse, recovered, previousPath } = value
  return typeof before === 'boolean' && typeof after === 'boolean' && typeof coarse === 'boolean'
    && (recovered === undefined || recovered === true)
    && (previousPath === undefined || (typeof previousPath === 'string' && previousPath.length > 0))
    && Array.isArray(hunks) && hunks.every(isHunk)
}

/**
 * The undo a Host advertises after a restore wrote files back. A reader sees
 * the action only when this field arrives, so a Host that never implemented
 * the undo route simply offers no action.
 */
export interface PendingUndoAvailability {
  /** Present only when the Host can replay the last restore. */
  available: true
  /** Display paths the last restore wrote back, which the undo would put back. */
  files: string[]
}

/** The accumulated changes the pending route serves, plus the undo a Host may advertise after a restore. */
export type PendingChanges = WorkspacePendingChanges & { undo?: PendingUndoAvailability }

/** The comparison of one pending file, as the Host computed it. */
export type PendingDiff = WorkspaceFileDiff

/**
 * Validate a pending file read from the pending route.
 * @param value - decoded JSON.
 * @returns whether the record carries a path and a display path.
 */
export function isPendingFile(value: unknown): value is WorkspacePendingFile {
  if (!isRecord(value)) return false
  const { path, display, status } = value
  return typeof path === 'string' && path.length > 0 && typeof display === 'string' && display.length > 0
    && (status === 'added' || status === 'deleted' || status === 'modified' || status === 'moved')
}

/**
 * Read the undo availability a pending payload advertises.
 * @param value - decoded pending payload.
 * @returns the availability when the Host names the files its last restore wrote back, or undefined for any other shape.
 */
export function pendingUndoOf(value: unknown): PendingUndoAvailability | undefined {
  if (!isRecord(value)) return undefined
  const undo = value.undo
  if (!isRecord(undo) || undo.available !== true) return undefined
  const files = undo.files
  return Array.isArray(files) && files.every(file => typeof file === 'string') ? { available: true, files } : undefined
}

/**
 * Validate the pending list read from the pending route. The optional `undo`
 * field is checked separately by {@link pendingUndoOf}, so a Host regression
 * there cannot hide the list itself. Turns are the un-acknowledged ones, so a
 * list may name none only while the Host still advertises an undo it serves for
 * them; an emptied list without one is not a payload this reader accepts.
 * @param value - decoded JSON.
 * @returns whether the value names a turn list and a complete file list.
 */
export function isPendingChanges(value: unknown): value is WorkspacePendingChanges {
  if (!isRecord(value)) return false
  const { turns, files } = value
  return Array.isArray(turns) && turns.every(turn => Number.isSafeInteger(turn) && (turn as number) >= 1)
    && (turns.length > 0 || pendingUndoOf(value) !== undefined)
    && Array.isArray(files) && files.every(isPendingFile)
}

/**
 * Read a pending payload, keeping only the undo it actually advertises.
 * @param value - decoded JSON.
 * @returns the listed changes with the validated undo, or undefined when the required shape is missing.
 */
export function pendingChangesOf(value: unknown): PendingChanges | undefined {
  if (!isPendingChanges(value)) return undefined
  const undo = pendingUndoOf(value)
  // Always rebuild, so a malformed undo field never reaches a reader as an offer.
  return undo === undefined ? { turns: value.turns, files: value.files } : { turns: value.turns, files: value.files, undo }
}

/**
 * Build authenticated coordinates for a Session's accumulated un-acknowledged changes.
 * @param sessionId - owning Session.
 * @returns document-relative pending route.
 */
export function pendingChangesUrl(sessionId: SessionId): string {
  return `${PENDING_CHANGES_ROUTE}?${new URLSearchParams({ sessionId })}`
}

/**
 * Build authenticated coordinates for one pending file's accumulated comparison.
 * @param sessionId - owning Session.
 * @param index - the file's index in the pending list.
 * @returns document-relative pending comparison route.
 */
export function pendingDiffUrl(sessionId: SessionId, index: number): string {
  return `${PENDING_DIFF_ROUTE}?${new URLSearchParams({ sessionId, index: String(index) })}`
}

/** The outcome the pending restore route serves. */
export interface PendingRestoreOutcome {
  restored: string[]
  kept: string[]
  unsupported: string[]
}

/**
 * Validate a pending restore outcome read from its route.
 * @param value - decoded JSON.
 * @returns whether every group is a list of display paths.
 */
export function isPendingRestoreOutcome(value: unknown): value is PendingRestoreOutcome {
  if (!isRecord(value)) return false
  const { restored, kept, unsupported } = value
  const listOfStrings = (list: unknown): boolean => Array.isArray(list) && list.every(item => typeof item === 'string')
  return listOfStrings(restored) && listOfStrings(kept) && listOfStrings(unsupported)
}

/**
 * Build authenticated coordinates for accepting named pending files.
 * @param sessionId - owning Session.
 * @param paths - display paths to accept, or every pending file when omitted.
 * @returns document-relative accept route.
 */
export function pendingAcceptUrl(sessionId: SessionId, paths?: readonly string[]): string {
  const query = new URLSearchParams({ sessionId })
  for (const path of paths ?? []) query.append('path', path)
  return `${PENDING_ACCEPT_ROUTE}?${query}`
}

/**
 * Build authenticated coordinates for restoring pending files.
 * @param sessionId - owning Session.
 * @param indexes - indexes in the pending list, or every pending file when omitted.
 * @param force - whether files changed since their last turn are restored too.
 * @returns document-relative pending restore route.
 */
export function pendingRestoreUrl(sessionId: SessionId, indexes?: readonly number[], force = false): string {
  const query = new URLSearchParams({ sessionId })
  for (const index of indexes ?? []) query.append('index', String(index))
  if (force) query.set('force', '1')
  return `${PENDING_RESTORE_ROUTE}?${query}`
}

/**
 * Build authenticated coordinates for undoing the last restore of pending files.
 * @param sessionId - owning Session.
 * @returns document-relative pending undo route.
 */
export function pendingUndoUrl(sessionId: SessionId): string {
  return `${PENDING_UNDO_ROUTE}?${new URLSearchParams({ sessionId })}`
}

/**
 * Build authenticated coordinates for acknowledging a Session's pending changes.
 * @param sessionId - owning Session.
 * @returns document-relative acknowledge route.
 */
export function pendingAcknowledgeUrl(sessionId: SessionId): string {
  return `${PENDING_ACKNOWLEDGE_ROUTE}?${new URLSearchParams({ sessionId })}`
}

/**
 * Validate the `workspace/changes` event data read from a Session log.
 * @param value - decoded durable event data.
 * @returns whether the event names a turn.
 */
/**
 * Validate one `workspace/changes` payload, including the summary a newer Host persists with it.
 * @param value - decoded event data.
 * @returns whether the payload names a turn and, when present, carries a well-formed summary.
 */
export function isChangesEvent(value: unknown): value is ChangesEvent {
  if (!isRecord(value) || !Number.isSafeInteger(value.turn) || (value.turn as number) < 1) return false
  return value.summary === undefined || isChangesSummary(value.summary)
}

/**
 * Build authenticated coordinates for the summary one `workspace/changes` event announced.
 * @param sessionId - owning Session.
 * @param seq - event sequence.
 * @returns document-relative summary route.
 */
export function changesSummaryUrl(sessionId: SessionId, seq: number): string {
  return `${CHANGED_FILES_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq) })}`
}

/**
 * Build authenticated coordinates for one listed file's comparison.
 * @param sessionId - owning Session.
 * @param seq - workspace/changes event sequence.
 * @param index - original index in the summary's files array.
 * @returns document-relative comparison route.
 */
export function changesDiffUrl(sessionId: SessionId, seq: number, index: number): string {
  return `${CHANGES_DIFF_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq), index: String(index) })}`
}

/**
 * Build authenticated coordinates for a changed file's native open.
 * @param sessionId - owning Session.
 * @param seq - workspace/changes event sequence.
 * @param index - original index in the summary's files array.
 * @returns document-relative action route.
 */
export function changedFileUrl(sessionId: SessionId, seq: number, index: number): string {
  return `${CHANGES_OPEN_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq), index: String(index) })}`
}

/**
 * The right-Sidebar address of one turn's review. The Session and the event
 * sequence identify the content; the turn rides along for the tab title.
 * @param coordinates - viewed Session, announcing event, and turn.
 * @returns a `dsh-resource://changes-review/session/…` address.
 */
export function changesReviewAddress(coordinates: ChangesReviewCoordinates): string {
  const { sessionId, seq, turn } = coordinates
  return `${CHANGES_REVIEW_ADDRESS}${encodeURIComponent(sessionId)}/${seq}/${turn}`
}

/**
 * Read the coordinates back out of a review address.
 * @param address - a resource address.
 * @returns the coordinates, or undefined for any other address.
 */
export function parseChangesReviewAddress(address: string): ChangesReviewCoordinates | undefined {
  if (!address.startsWith(CHANGES_REVIEW_ADDRESS)) return undefined
  const parts = address.slice(CHANGES_REVIEW_ADDRESS.length).split('/')
  if (parts.length !== 3) return undefined
  const [sessionId, seq, turn] = parts as [string, string, string]
  if (sessionId === '' || !/^\d+$/.test(seq) || !/^[1-9]\d*$/.test(turn)) return undefined
  try {
    return { sessionId: decodeURIComponent(sessionId) as SessionId, seq: Number(seq), turn: Number(turn) }
  } catch {
    // A malformed percent sequence is not an address this package minted.
    return undefined
  }
}
