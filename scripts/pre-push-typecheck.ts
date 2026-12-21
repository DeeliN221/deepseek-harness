/**
 * Pre-push type-check entry that skips work already satisfied by the remote,
 * a concurrent push, or a recorded pass for the same working tree.
 * @module scripts/pre-push-typecheck
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pnpmCommand } from './release/process.ts'
import { hasTypecheckPass, recordTypecheckPass, typecheckFingerprint } from './typecheck-cache.ts'

/** One ref update passed by Git to a pre-push hook. */
export interface PrePushRef {
  /** Local ref name. */
  readonly localRef: string
  /** Local object name, all zeros for a deletion. */
  readonly localOid: string
  /** Remote ref name. */
  readonly remoteRef: string
  /** Remote object name captured by Git before the hook. */
  readonly remoteOid: string
}

interface ActivePush {
  readonly pid: number | null
  readonly startedAt: number
}

const GIT_TIMEOUT_MS = 30_000
const REMOTE_TIMEOUT_MS = 20_000
const ACTIVE_PUSH_MAX_AGE_MS = 10 * 60 * 1000
const WAIT_FOR_OTHER_PUSH_MS = 5 * 60 * 1000
const LOCK_WAIT_MS = 30_000
const ACTIVE_FILE = 'dsh-prepush-active.json'
const LOCK_DIRECTORY = 'dsh-prepush-lock'
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleep(milliseconds: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, milliseconds)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isZeroObjectId(oid: string): boolean {
  return /^0+$/u.test(oid)
}

/**
 * Parse the ref-update lines Git streams to a pre-push hook.
 * @param input - Raw hook stdin.
 * @returns recognized ref updates in input order.
 */
export function parsePrePushLines(input: string): PrePushRef[] {
  const refs: PrePushRef[] = []
  for (const line of input.split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u)
    if (parts.length !== 4) continue
    const [localRef, localOid, remoteRef, remoteOid] = parts
    if (localRef === undefined || localOid === undefined || remoteRef === undefined || remoteOid === undefined) continue
    if (!/^[0-9a-f]{40,64}$/u.test(localOid) || !/^[0-9a-f]{40,64}$/u.test(remoteOid)) continue
    refs.push({ localRef, localOid, remoteRef, remoteOid })
  }
  return refs
}

function git(root: string, args: readonly string[], timeout = GIT_TIMEOUT_MS): { readonly ok: boolean; readonly stdout: string } {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  })
  return result.error === undefined && result.status === 0
    ? { ok: true, stdout: result.stdout }
    : { ok: false, stdout: '' }
}

function gitCommonDirectory(root: string): string | undefined {
  const result = git(root, ['rev-parse', '--git-common-dir'])
  if (!result.ok) return undefined
  const directory = result.stdout.trim()
  return directory.length === 0 ? undefined : resolve(root, directory)
}

function remoteNameFor(root: string, localRef: string): string | undefined {
  const branch = /^refs\/heads\/(.+)$/u.exec(localRef)?.[1]
  if (branch === undefined) return undefined
  const configured = git(root, ['config', '--get', `branch.${branch}.remote`], 5_000)
  if (!configured.ok) return undefined
  const remote = configured.stdout.trim()
  return remote.length > 0 ? remote : undefined
}

function refRemoteSha(root: string, remote: string, remoteRef: string): string | undefined {
  const result = git(root, ['ls-remote', '--exit-code', remote, remoteRef], REMOTE_TIMEOUT_MS)
  if (!result.ok) return undefined
  for (const line of result.stdout.split(/\r?\n/u)) {
    const [sha, name] = line.trim().split(/\s+/u)
    if (sha !== undefined && name === remoteRef && /^[0-9a-f]{40,64}$/u.test(sha)) return sha
  }
  return undefined
}

/**
 * Test whether the remote tips already contain every non-deletion ref being pushed.
 * @param root - Repository checkout whose object store resolves the remote tips.
 * @param refs - Ref updates received from the pre-push hook.
 * @returns whether no pushed commit remains to validate against the remote.
 */
export function remoteContainsAll(root: string, refs: readonly PrePushRef[]): boolean {
  const pushed = refs.filter(ref => !isZeroObjectId(ref.localOid))
  if (pushed.length === 0) return true
  const tips = new Map<string, string | undefined>()
  for (const ref of pushed) {
    const remote = remoteNameFor(root, ref.localRef)
    if (remote === undefined) return false
    const key = `${remote}\0${ref.remoteRef}`
    if (!tips.has(key)) tips.set(key, refRemoteSha(root, remote, ref.remoteRef))
    const tip = tips.get(key)
    if (tip === undefined) return false
    if (tip === ref.localOid) continue
    const resolved = git(root, ['rev-parse', '--verify', `${tip}^{commit}`], 5_000)
    if (!resolved.ok) return false
    if (git(root, ['merge-base', '--is-ancestor', ref.localOid, resolved.stdout.trim()], 5_000).ok) continue
    return false
  }
  return true
}

function readStdin(): string {
  if (process.stdin.isTTY === true) return ''
  try {
    return readFileSync(0, 'utf8')
  } catch (_error) {
    return ''
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return isErrnoException(error) && error.code === 'EPERM'
  }
}

function commandOf(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ').trim()
    } catch (_error) {
      // Fall back to ps below when procfs is unavailable.
    }
  }
  const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 })
  if (result.error !== undefined || result.status !== 0) return undefined
  const command = result.stdout.trim()
  return command.length > 0 ? command : undefined
}

function parentOf(pid: number): number | undefined {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ppid = Number.parseInt(fields[1] ?? '', 10)
      if (Number.isSafeInteger(ppid) && ppid >= 0) return ppid
    } catch (_error) {
      // Fall back to ps below when procfs is unavailable.
    }
  }
  const result = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 })
  if (result.error !== undefined || result.status !== 0) return undefined
  const ppid = Number.parseInt(result.stdout.trim(), 10)
  return Number.isSafeInteger(ppid) && ppid >= 0 ? ppid : undefined
}

function findGitPushPid(): number | undefined {
  let pid = process.ppid
  for (let depth = 0; depth < 16 && pid > 1; depth += 1) {
    const command = commandOf(pid)
    if (command !== undefined && /\bgit(?:-core)?(?:\.exe)?\b[^\n]*\spush(?:\s|$)/u.test(command)) return pid
    const parent = parentOf(pid)
    if (parent === undefined || parent === pid) break
    pid = parent
  }
  return undefined
}

function parseActivePush(text: string): ActivePush | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (_error) {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const startedAt = value['startedAt']
  const pid = value['pid']
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return undefined
  if (pid !== null && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) return undefined
  return { pid, startedAt }
}

function readActivePush(commonDirectory: string): ActivePush | undefined {
  const path = join(commonDirectory, ACTIVE_FILE)
  if (!existsSync(path)) return undefined
  try {
    return parseActivePush(readFileSync(path, 'utf8'))
  } catch (_error) {
    return undefined
  }
}

function isOtherActivePush(record: ActivePush | undefined, ownPid: number | undefined): record is ActivePush & { readonly pid: number } {
  if (record === undefined || record.pid === null) return false
  if (Date.now() - record.startedAt > ACTIVE_PUSH_MAX_AGE_MS) return false
  if (record.pid === ownPid) return false
  return pidAlive(record.pid)
}

function acquireLock(commonDirectory: string): string | undefined {
  const lockDirectory = join(commonDirectory, LOCK_DIRECTORY)
  const deadline = Date.now() + LOCK_WAIT_MS
  while (true) {
    try {
      mkdirSync(lockDirectory, { mode: 0o700 })
      writeFileSync(join(lockDirectory, 'pid'), `${String(process.pid)}\n`, { mode: 0o600 })
      return lockDirectory
    } catch (error: unknown) {
      const code = isErrnoException(error) ? error.code : undefined
      if (code !== 'EEXIST') return undefined
      try {
        const owner = Number.parseInt(readFileSync(join(lockDirectory, 'pid'), 'utf8').trim(), 10)
        const age = Date.now() - statSync(lockDirectory).mtimeMs
        if ((Number.isSafeInteger(owner) && owner > 0 && !pidAlive(owner)) || age > 60_000) {
          rmSync(lockDirectory, { recursive: true, force: true })
          continue
        }
      } catch (_error) {
        // The owner file may not be written yet; retry until the deadline.
      }
      if (Date.now() > deadline) return undefined
      sleep(50)
    }
  }
}

function writeActivePush(commonDirectory: string, ownPid: number | undefined): void {
  const target = join(commonDirectory, ACTIVE_FILE)
  const temporary = `${target}.${String(process.pid)}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify({ pid: ownPid ?? null, startedAt: Date.now() })}\n`, { mode: 0o600 })
    renameSync(temporary, target)
  } catch (error: unknown) {
    if (existsSync(temporary)) rmSync(temporary, { force: true })
    console.warn(`pre-push: could not record the active push: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function recordOwnPush(commonDirectory: string, ownPid: number | undefined): void {
  const lock = acquireLock(commonDirectory)
  try {
    writeActivePush(commonDirectory, ownPid)
  } finally {
    if (lock !== undefined) rmSync(lock, { recursive: true, force: true })
  }
}

function waitForOtherPush(root: string, refs: readonly PrePushRef[], record: ActivePush & { readonly pid: number }): boolean {
  const deadline = Date.now() + WAIT_FOR_OTHER_PUSH_MS
  let polls = 0
  while (Date.now() < deadline) {
    if (polls % 5 === 0 && remoteContainsAll(root, refs)) return true
    if (!pidAlive(record.pid) || Date.now() - record.startedAt > ACTIVE_PUSH_MAX_AGE_MS) break
    polls += 1
    sleep(1_000)
  }
  return remoteContainsAll(root, refs)
}

function main(): number {
  const root = process.cwd()
  const refs = parsePrePushLines(readStdin())
  const refsKnown = refs.length > 0
  const pushed = refs.filter(ref => !isZeroObjectId(ref.localOid))
  if (refsKnown && pushed.length === 0) {
    console.log('pre-push: no commits to validate, skipping typecheck')
    return 0
  }
  if (refsKnown && remoteContainsAll(root, pushed)) {
    console.log('pre-push: pushed commit already present on the remote, skipping typecheck')
    return 0
  }
  const commonDirectory = gitCommonDirectory(root)
  const ownPid = findGitPushPid()
  if (refsKnown) {
    const active = commonDirectory === undefined ? undefined : readActivePush(commonDirectory)
    if (isOtherActivePush(active, ownPid) && waitForOtherPush(root, pushed, active)) {
      console.log('pre-push: another push delivered this commit, skipping typecheck')
      return 0
    }
    if (commonDirectory !== undefined) recordOwnPush(commonDirectory, ownPid)
    if (remoteContainsAll(root, pushed)) {
      console.log('pre-push: another push delivered this commit, skipping typecheck')
      return 0
    }
  }
  const fingerprint = typecheckFingerprint(root)
  if (fingerprint !== undefined && hasTypecheckPass(root, fingerprint)) {
    console.log('pre-push: typecheck already passed for this tree, skipping')
    return 0
  }
  const [command, ...prefix] = pnpmCommand()
  const result = spawnSync(command, [...prefix, 'run', 'typecheck'], { cwd: root, stdio: 'inherit' })
  if (result.error !== undefined) {
    console.error(`pre-push: typecheck could not start: ${result.error.message}`)
    return 1
  }
  if (result.status === 0 && fingerprint !== undefined) recordTypecheckPass(root, fingerprint)
  return result.status ?? 1
}

if (import.meta.main) process.exitCode = main()
