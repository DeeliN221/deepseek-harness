/**
 * Working-tree fingerprint and shared success markers for full type checks.
 * @module scripts/typecheck-cache
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { resolveCompilerSelection } from './typescript-compiler.ts'

/** Maximum number of untracked files included in a fingerprint. */
const UNTRACKED_FILE_LIMIT = 500
/** Maximum total bytes of untracked content included in a fingerprint. */
const UNTRACKED_BYTE_LIMIT = 32 * 1024 * 1024
/** Maximum number of retained success markers. */
const CACHE_ENTRY_LIMIT = 32

/** Only files that can enter a TypeScript program affect the type-check result. */
function isTypecheckRelevantUntracked(path: string): boolean {
  if (path === '.dsh' || path.startsWith('.dsh/')) return false
  return /\.(?:[cm]?[jt]sx?|json)$/u.test(path)
}

function runGit(root: string, args: readonly string[]): { readonly ok: boolean; readonly stdout: string } {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  })
  return result.error === undefined && result.status === 0
    ? { ok: true, stdout: result.stdout }
    : { ok: false, stdout: '' }
}

/**
 * Hash the type-check inputs: committed tree, tracked changes, untracked files, and toolchain identity.
 * @param root - Repository checkout containing the type-check inputs.
 * @param env - Environment whose compiler selection changes the result.
 * @returns a hex digest, or undefined when the checkout exceeds the fingerprint limits.
 */
export function typecheckFingerprint(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const absoluteRoot = resolve(root)
  const head = runGit(absoluteRoot, ['rev-parse', '--verify', 'HEAD'])
  if (!head.ok) return undefined
  const diff = runGit(absoluteRoot, ['diff', '--binary', 'HEAD', '--'])
  if (!diff.ok) return undefined
  const untracked = runGit(absoluteRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
  if (!untracked.ok) return undefined
  const paths = untracked.stdout.split('\0').filter(path => path.length > 0 && isTypecheckRelevantUntracked(path)).sort()
  if (paths.length > UNTRACKED_FILE_LIMIT) return undefined
  const hash = createHash('sha256')
  hash.update(head.stdout.trim()).update('\0')
  hash.update(diff.stdout).update('\0')
  hash.update(`node:${process.version}|${process.platform}|${process.arch}\0`)
  let compiler: string
  try {
    compiler = resolveCompilerSelection(env).compiler
  } catch (_error) {
    return undefined
  }
  hash.update(`compiler:${compiler}|ci:${env.CI ?? ''}\0`)
  let bytes = 0
  for (const path of paths) {
    const full = join(absoluteRoot, path)
    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(full)
    } catch (_error) {
      return undefined
    }
    hash.update(path).update('\0')
    if (info.isSymbolicLink()) {
      let target: string
      try {
        target = readlinkSync(full)
      } catch (_error) {
        return undefined
      }
      hash.update(`link:${target}`)
    } else if (info.isFile()) {
      bytes += info.size
      if (bytes > UNTRACKED_BYTE_LIMIT) return undefined
      let content: Buffer
      try {
        content = readFileSync(full)
      } catch (_error) {
        return undefined
      }
      hash.update(content)
    } else {
      return undefined
    }
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Locate the shared cache directory under the repository's common Git directory.
 * @param root - Any worktree of the repository.
 * @returns the absolute cache directory, or undefined outside a Git repository.
 */
export function typecheckCacheDirectory(root: string): string | undefined {
  const absoluteRoot = resolve(root)
  const common = runGit(absoluteRoot, ['rev-parse', '--git-common-dir'])
  if (!common.ok) return undefined
  const directory = common.stdout.trim()
  return directory.length === 0 ? undefined : join(resolve(absoluteRoot, directory), 'dsh-typecheck-cache')
}

/**
 * Test whether a successful type-check marker exists for a fingerprint.
 * @param root - Repository checkout.
 * @param fingerprint - Fingerprint returned by {@link typecheckFingerprint}.
 * @returns whether the marker exists.
 */
export function hasTypecheckPass(root: string, fingerprint: string): boolean {
  const directory = typecheckCacheDirectory(root)
  return directory !== undefined && existsSync(join(directory, `${fingerprint}.json`))
}

function pruneCache(directory: string, keep: string): void {
  const entries = readdirSync(directory)
    .filter(name => name.endsWith('.json'))
    .flatMap((name) => {
      const path = join(directory, name)
      try {
        return [{ path, mtime: statSync(path).mtimeMs }]
      } catch (_error) {
        return []
      }
    })
    .sort((left, right) => right.mtime - left.mtime)
  for (const entry of entries.slice(CACHE_ENTRY_LIMIT)) {
    if (entry.path !== keep) rmSync(entry.path, { force: true })
  }
}

/**
 * Record a successful type check for a fingerprint; failures never mask the caller's result.
 * @param root - Repository checkout.
 * @param fingerprint - Fingerprint returned by {@link typecheckFingerprint}.
 */
export function recordTypecheckPass(root: string, fingerprint: string): void {
  try {
    const directory = typecheckCacheDirectory(root)
    if (directory === undefined) return
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, `${fingerprint}.json`)
    const temporary = `${target}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ at: new Date().toISOString(), node: process.version })}\n`, { mode: 0o600 })
    renameSync(temporary, target)
    pruneCache(directory, target)
  } catch (error: unknown) {
    console.warn(`typecheck-cache: could not record a successful type check: ${error instanceof Error ? error.message : String(error)}`)
  }
}
