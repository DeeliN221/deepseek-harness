/** Host-private, read-only comparisons. File coordinates come from an owned change announcement. */
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdCompress, zstdDecompress } from 'node:zlib'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceChanges, WorkspaceChangesSummary, WorkspaceFileDiff, WorkspaceHistoryDiff } from './types.ts'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
// Bound both disk reads and decompression even when the stored bytes are corrupt.
const maxBytes = 64 * 1024 * 1024
const digest = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')

type TextDiff = Extract<WorkspaceFileDiff, { kind: 'text' }>
type Announcement = Parameters<WorkspaceChanges['history']>[1]

function address(root: string, id: SessionId, summary: WorkspaceChangesSummary, index: number) {
  const file = summary.files[index]
  if (!file) throw new RangeError('Comparison index outside summary')
  const key = digest(JSON.stringify([id, summary.turn, summary.cwd, index, file.path, file.display, file.added, file.deleted]))
  return { directory: join(root, digest(id)), key }
}

// The event identifies the comparison independently of the Host directory and compression version.
function comparisonDigest(turn: number, index: number, diff: TextDiff): string {
  return digest(JSON.stringify([turn, index, diff]))
}

function recoveryKey(key: string, event: Announcement): string {
  return digest(JSON.stringify([key, event.seq, event.time, event.data.summary]))
}

/**
 * Save only the displayed hunks. A failed write leaves the live comparison intact.
 * @param root - private storage configured for this Host.
 * @param id - recording Session.
 * @param summary - turn and file identity.
 * @param index - position in the announcement.
 * @param diff - comparison computed from the two snapshots.
 * @param signal - cancels publication.
 * @returns the content digest or a size refusal.
 */
export async function saveHistory(
  root: string, id: SessionId, summary: WorkspaceChangesSummary, index: number, diff: TextDiff, signal: AbortSignal,
): Promise<string> {
  const { directory, key } = address(root, id, summary, index)
  const text = JSON.stringify({ key, diff })
  if (Buffer.byteLength(text) > maxBytes) return 'not-saved'
  const bytes = await compress(text)
  if (bytes.length > maxBytes) return 'not-saved'
  const ref = comparisonDigest(summary.turn, index, diff)
  signal.throwIfAborted()
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid comparison root')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid comparison directory')
  const temporary = join(directory, randomUUID())
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', signal })
    signal.throwIfAborted()
    await rename(temporary, join(directory, `${ref}.zst`))
  } finally {
    await rm(temporary, { force: true })
  }
  return ref
}

function isHunk(hunk: unknown): boolean {
  if (!hunk || typeof hunk !== 'object' || !('oldStart' in hunk) || !('newStart' in hunk)
    || !('oldLines' in hunk) || !('newLines' in hunk) || !('lines' in hunk) || !Array.isArray(hunk.lines)) return false
  return [hunk.oldStart, hunk.newStart, hunk.oldLines, hunk.newLines].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
    && hunk.lines.every((line: unknown) => typeof line === 'string' && /^[ +\-]/.test(line))
}

function isText(value: unknown): value is TextDiff {
  return !!value && typeof value === 'object' && 'kind' in value && value.kind === 'text'
    && 'before' in value && typeof value.before === 'boolean' && 'after' in value && typeof value.after === 'boolean'
    && 'coarse' in value && typeof value.coarse === 'boolean'
    && (!('previousPath' in value) || typeof value.previousPath === 'string')
    && 'path' in value && typeof value.path === 'string' && 'display' in value && typeof value.display === 'string'
    && 'hunks' in value && Array.isArray(value.hunks) && value.hunks.every(isHunk)
}

/**
 * Read one verified comparison. Git recoveries belong to a single event.
 * @param root - private storage configured for this Host.
 * @param id - recording Session.
 * @param event - change announcement from that Session.
 * @param index - file position in the announcement.
 * @param signal - cancels the read.
 * @returns a comparison or an explanation for that file.
 */
export const readHistory = async (
  root: string | undefined, id: SessionId, event: Announcement, index: number, signal: AbortSignal,
): Promise<WorkspaceHistoryDiff> => {
  signal.throwIfAborted()
  const { summary, previews } = event.data
  const file = summary?.files[index]
  if (!summary || !file) return { kind: 'unavailable', reason: 'index' }
  const { path, display } = file
  const ref = previews?.[index]
  if (file.binary) return { kind: 'binary', path, display }
  if (file.oversized) return { kind: 'oversized', path, display }
  const invalid = { kind: 'unavailable', reason: 'invalid' } as const
  if (previews !== undefined && (!Array.isArray(previews) || typeof ref !== 'string')) return invalid
  if (ref === 'not-saved' || ref === 'save-denied' || ref === 'disk-full') return { kind: 'unavailable', reason: ref }
  if (ref === 'binary' || ref === 'oversized') return { kind: ref, path, display }
  if (ref !== undefined && !/^[0-9a-f]{64}$/.test(ref)) return invalid
  const absent = { kind: 'unavailable', reason: ref === undefined ? 'summary-only' : 'missing' } as const
  if (!root) return absent
  const { directory, key } = address(root, id, summary, index)
  const expected = ref === undefined ? recoveryKey(key, event) : key
  const name = ref ?? `recovered-${expected}`
  let bytes: Buffer
  try {
    if (!(await lstat(root)).isDirectory() || !(await lstat(directory)).isDirectory()) return invalid
    const target = join(directory, `${name}.zst`)
    if (!(await lstat(target)).isFile()) return invalid
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > maxBytes || stat.size === 0) return invalid
      bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
        if (!bytesRead) return invalid
        offset += bytesRead
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    signal.throwIfAborted()
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return absent
    if (code === 'ELOOP' || code === 'ENOTDIR') return invalid
    return { kind: 'unavailable', reason: code === 'EACCES' || code === 'EPERM' ? 'denied' : 'read-failed' }
  }
  if (ref === undefined) {
    if (bytes.subarray(0, 64).toString() !== digest(bytes.subarray(64))) return invalid
    bytes = bytes.subarray(64)
  }
  let saved: unknown
  try {
    saved = JSON.parse((await decompress(bytes, { maxOutputLength: maxBytes })).toString())
  } catch {
    // A checksum alone cannot establish a supported compression or JSON format.
    return invalid
  }
  signal.throwIfAborted()
  if (!saved || typeof saved !== 'object' || !('key' in saved) || saved.key !== expected
    || !('diff' in saved) || !isText(saved.diff) || saved.diff.path !== path || saved.diff.display !== display) return invalid
  if (ref !== undefined && comparisonDigest(summary.turn, index, saved.diff) !== ref) return invalid
  const { before, after, coarse, hunks, previousPath } = saved.diff
  return { kind: 'text', path, display, before, after, coarse, hunks, ...previousPath && { previousPath }, ...ref === undefined && { recovered: true } }
}
