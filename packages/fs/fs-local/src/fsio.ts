/**
 * The shared file operations run on this machine with its native publication hooks, plus the local-only windowed and
 * streamed reads. Streams decode incrementally, so they apply the text rules of {@link fileOperation} chunk by chunk.
 * @module @deepseek-ai/dsh-fs-local/fsio
 */

import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { basename } from 'node:path'
import { homedir } from 'node:os'
import { FsError, type FsTargetKey, fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import {
  fileOperation, fileOperationError,
  type FileOperationHooks, type FileOperationRequest, type FileOperationResults,
} from '@deepseek-ai/dsh-util-file-operations'
import { copyFileDaclWin32, replaceFileWin32 } from './win32.ts'

/** A resolved local path: the absolute path shown to callers and its realpath identity. */
export interface LocalTarget {
  /** Absolute path (symlinks not resolved) — used for display. */
  displayPath: string
  /** Realpath identity — used as the stable target key and the I/O path. */
  targetKey: FsTargetKey
}

/**
 * The private staging directory of one publication: this process and a fresh UUID, so two writers of the same target
 * never stage into one directory.
 * @param path - the publication target.
 * @returns the directory name, relative to the target's directory.
 */
function stagingDirectoryName(path: string): string {
  return `.${basename(path)}.${process.pid}.${randomUUID()}.tmpdir`
}

/**
 * The staged file inside {@link stagingDirectoryName}.
 * @param path - the publication target.
 * @returns the file name, relative to the staging directory.
 */
function stagingFileName(path: string): string {
  return `${basename(path)}.tmp`
}

/** A publication over an existing regular file whose observed version the caller supplied. */
interface StagedVersionGuard {
  /** I/O path of the destination being replaced. */
  readonly path: string
  /** Caller-facing destination path for diagnostics. */
  readonly display: string
  /** Version token the destination was read at. */
  readonly version: string
}

/**
 * The destination a write or move replaces over its observed version.
 * @param request - the requested operation.
 * @returns the guarded destination, or undefined for an unconditional publication or a guarded creation.
 */
function stagedVersionGuard(request: FileOperationRequest): StagedVersionGuard | undefined {
  switch (request.op) {
    case 'write':
      return request.expected?.kind === 'replaceIfVersion'
        ? { path: request.path, display: request.display, version: request.expected.version } : undefined
    case 'move':
      return request.expected?.kind === 'replaceIfVersion'
        ? { path: request.destination, display: request.destinationDisplay, version: request.expected.version } : undefined
    default:
      return undefined
  }
}

/**
 * Re-check a guarded destination once its replacement is staged, so a change that lands while this process stages is
 * reported as stale instead of being overwritten by the pending publication. A vanished, substituted or version-moved
 * destination fails `FS_STALE_VERSION`, and the failed publication removes its own staging directory.
 * @param guard - the destination and the version it was read at.
 * @param staged - the caller's staging hook, which runs first so it observes the staged file.
 * @returns the composed staging hook.
 */
function stagedVersionRecheck(
  guard: StagedVersionGuard,
  staged: FileOperationHooks['inspectTemp'],
): NonNullable<FileOperationHooks['inspectTemp']> {
  return async (stagedPaths) => {
    await staged?.(stagedPaths)
    // The entry itself, not a symlink target: a link substituted during staging is not the observed file.
    const current = await localFileOperation({ op: 'lstat', path: guard.path, cwd: undefined })
    if (current?.type !== 'file' || current.version !== guard.version) {
      throw new FsError(`cannot write "${guard.display}": file changed since it was read`, 'FS_STALE_VERSION')
    }
  }
}

/**
 * Replace a guarded destination without the shared publication fallback: a destination that vanishes at native
 * replacement stays stale instead of being recreated from the staged file, because the caller's version no longer
 * describes the entry it was read from.
 * @param guard - the destination and the version it was read at.
 * @param replace - the native replacement this platform publishes with.
 * @returns the composed replacement.
 */
function guardedReplacement(
  guard: StagedVersionGuard,
  replace: NonNullable<FileOperationHooks['replaceFile']>,
): NonNullable<FileOperationHooks['replaceFile']> {
  return async (replaced, replacement) => {
    try {
      await replace(replaced, replacement)
    } catch (error: unknown) {
      if (!isENOENT(error)) throw error
      throw new FsError(`cannot write "${guard.display}": file changed since it was read`, 'FS_STALE_VERSION', { cause: error })
    }
  }
}

/** Whether a native publication failure means the destination disappeared. */
function isENOENT(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Run one shared file operation on this machine. Win32 security-preserving replacement, this process's staging names,
 * the post-staging version re-check of a guarded replacement and its no-recreate publication are the local defaults;
 * `hooks` override them and supply test hooks.
 * @param request - the operation.
 * @param signal - cancels the operation at its checkpoints (`FS_ABORTED`).
 * @param hooks - native publication steps and test hooks.
 * @returns the operation's result.
 * @throws FsError for every filesystem failure; defects reject unchanged.
 */
export async function localFileOperation<R extends FileOperationRequest>(
  request: R, signal?: AbortSignal, hooks: FileOperationHooks = {},
): Promise<FileOperationResults[R['op']]> {
  const guard = stagedVersionGuard(request)
  try {
    return await fileOperation(request, {
      fs, path, platform: process.platform, cwd: process.cwd(),
      hooks: {
        tempDirName: stagingDirectoryName, tempName: stagingFileName,
        copyFileDacl: copyFileDaclWin32, replaceFile: replaceFileWin32, ...hooks,
        ...guard === undefined ? {} : {
          replaceFile: guardedReplacement(guard, hooks.replaceFile ?? replaceFileWin32),
          inspectTemp: stagedVersionRecheck(guard, hooks.inspectTemp),
        },
      },
      ...signal === undefined ? {} : { signal },
    })
  } catch (error) {
    throw fileOperationError(error)
  }
}

/**
 * Replace a leading `~` with the host user's home directory in a caller-supplied path.
 * `~/` is recognized on every platform and `~\` only on Windows; `~user` and later `~`
 * segments stay literal. The rest of the spelling is kept so parent traversal still resolves physically.
 * @param requested - requested path from a model, plugin, or other caller; never a directory entry name.
 * @returns the path with its home prefix replaced, or `requested` unchanged.
 */
export function expandHomePrefix(requested: string): string {
  /* v8 ignore next -- Native Windows tests cover the `~\` prefix; POSIX keeps it literal. */
  if (requested === '~' || requested.startsWith('~/') || (process.platform === 'win32' && requested.startsWith('~\\'))) return `${homedir()}${requested.slice(1)}`
  return requested
}

function throwIfAborted(signal: AbortSignal | undefined, verb: string): void {
  if (signal?.aborted) throw new FsError(`${verb} aborted`, 'FS_ABORTED')
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

// --- Windowed and streamed reads ---

async function statRegularFile(target: LocalTarget, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal, 'read')
  let info
  try {
    info = await fs.stat(target.targetKey)
  } catch (error: unknown) {
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
  if (!info.isFile()) throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
}

/**
 * Read the bytes at `[offset, offset + length)` of a regular file with no
 * decoding or binary rejection. The window is the bound: the stream opens at
 * `offset` and closes after `length` bytes, so no more than the window is ever
 * buffered whatever the file's size; a window at or past the end is empty.
 * @param target - the resolved file to read.
 * @param range - `offset`, the 0-based first byte, and `length`, the largest byte count.
 * @param signal - aborts the read (`FS_ABORTED`).
 * @returns the window's bytes, at most `length` long.
 */
export async function readByteWindow(
  target: LocalTarget,
  range: { offset: number; length: number },
  signal?: AbortSignal,
): Promise<Uint8Array> {
  await statRegularFile(target, signal)
  if (range.length === 0) return new Uint8Array(0)
  const stream = createReadStream(target.targetKey, {
    start: range.offset,
    end: range.offset + range.length - 1,
    ...signal ? { signal } : {},
  })
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk)
      bytes += chunk.length
    }
  } catch (error: unknown) {
    /* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is deterministic. */
    if (isAbortError(error)) throw new FsError('read aborted', 'FS_ABORTED')
    /* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
  return Buffer.concat(chunks, bytes)
}

/**
 * Stream a whole regular UTF-8 text file as decoded text chunks: the text rules of a whole-file read (regular-file
 * check, NUL rejection in the leading sample, UTF-8 validation) applied across chunks by the shared text operation,
 * never holding the whole file.
 * @param target - the resolved file to stream.
 * @param signal - aborts the stream, including between chunks (`FS_ABORTED`).
 * @returns decoded text chunks in file order; chunk boundaries carry no meaning.
 */
export async function* streamWholeText(target: LocalTarget, signal?: AbortSignal): AsyncIterable<string> {
  await statRegularFile(target, signal)
  const stream = createReadStream(target.targetKey, signal ? { signal } : {})
  // The chunking stays local; the sample and UTF-8 rules are the shared per-step text operation.
  let tail: Uint8Array = new Uint8Array(0)
  let offset = 0
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const step = await localFileOperation({ op: 'text', bytes: chunk, tail, offset, final: false, display: target.displayPath })
      tail = step.tail
      offset += chunk.length
      yield step.text
    }
    // A character split across the end of the file is incomplete text, which this final step rejects.
    yield (await localFileOperation({ op: 'text', bytes: new Uint8Array(0), tail, offset, final: true, display: target.displayPath })).text
  } catch (error: unknown) {
    /* v8 ignore next -- a mid-stream abort needs cancellation racing an active read; pre-abort is caught by throwIfAborted. */
    if (isAbortError(error)) throw new FsError('read aborted', 'FS_ABORTED')
    /* v8 ignore next -- needs a permission fault after a successful stat; Windows chmod cannot deny reads, POSIX covers it. */
    throw fsErrorFromErrno('read', target.displayPath, error)
  }
}
