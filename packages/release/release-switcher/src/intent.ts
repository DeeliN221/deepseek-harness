/**
 * The intent a switch leaves behind so the process that comes up can finish it.
 *
 * A switch restarts the process that would otherwise report its own result, so
 * the transaction cannot be one call: the running host writes what it is about
 * to do, the restarted host judges what came up, and either commits or points
 * back. The file is the only state that survives the restart, and it is cleared
 * on every terminal outcome so a device cannot re-enter a rolling-back loop.
 *
 * @module @deepseek-ai/dsh-release-switcher/intent
 */

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LedgerEntry, SwitchActor } from '@deepseek-ai/dsh-release-ledger'

/** A set and the directory it is installed under. */
export interface IntentTarget {
  /** Set identity. */
  readonly id: string
  /** Absolute directory the process must run from. */
  readonly setRoot: string
}

/** Which half of the transaction the file is waiting on. */
export type IntentPhase = 'judge' | 'rollback'

/** What the next start has to do. */
export interface SwitchIntent {
  /** Format version, so a stale file from an older build is recognisable. */
  readonly schemaVersion: 1
  /** Half of the transaction still to run. */
  readonly phase: IntentPhase
  /** Device the switch runs on. */
  readonly device: string
  /** Who asked for it. */
  readonly actor: SwitchActor
  /** Set the switch is moving to. */
  readonly target: IntentTarget
  /** Set to return to when the target does not come up. */
  readonly previous: IntentTarget | null
  /** When the intent was first written. */
  readonly requestedAt: string
  /** Path to the captured switch log, or `null`. */
  readonly logPath: string | null
  /** Product version the target set declares. */
  readonly targetVersion: string
  /** Artifact manifest digest of the target set, carried so the entry can name it. */
  readonly manifestSha256: string
  /** Profile snapshot digest of the target set. */
  readonly profileSha256: string
  /** Packages the target device's allowlist drops. */
  readonly filteredPlugins: readonly string[]
}

/**
 * The set the restarted host is actually running.
 * @param intent - the pending intent.
 * @returns the target during `judge`, the previous set during `rollback`.
 */
export function runningTarget(intent: SwitchIntent): IntentTarget {
  if (intent.phase === 'judge') return intent.target
  if (intent.previous === null) throw new Error(`rollback intent for ${intent.target.id} names no previous set`)
  return intent.previous
}

/**
 * Write an intent so a crash mid-write cannot leave a half-readable file.
 * @param path - absolute intent path; parent directories are created.
 * @param intent - the intent to persist.
 */
export async function writeIntent(path: string, intent: SwitchIntent): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${process.pid}-${String(Date.now())}.intent.tmp`)
  await writeFile(temporary, `${JSON.stringify(intent)}\n`, 'utf8')
  await rename(temporary, path)
}

/**
 * Read the pending intent, if this device has one.
 * @param path - absolute intent path.
 * @returns the intent, or `null` when the device is not mid-switch.
 * @throws Error when the file exists but cannot be used, so a corrupt intent is not silently dropped.
 */
export async function readIntent(path: string): Promise<SwitchIntent | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`switch intent in ${path} is not JSON`)
  }
  const intent = parsed as Partial<SwitchIntent>
  if (intent.schemaVersion !== 1) throw new Error(`switch intent in ${path} has an unknown schema version`)
  if (intent.phase !== 'judge' && intent.phase !== 'rollback') throw new Error(`switch intent in ${path} names no usable phase`)
  if (intent.target === undefined || typeof intent.target.id !== 'string' || typeof intent.target.setRoot !== 'string') {
    throw new Error(`switch intent in ${path} names no target set`)
  }
  return intent as SwitchIntent
}

/**
 * Remove the intent once the transaction reached a terminal outcome.
 * @param path - absolute intent path; an already absent file is not an error.
 */
export async function clearIntent(path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
}

/** What the running host decides to do next. */
export type IntentDecision =
  | { readonly kind: 'commit'; readonly entry: LedgerEntry }
  | { readonly kind: 'rollback'; readonly intent: SwitchIntent }
  | { readonly kind: 'failed'; readonly entry: LedgerEntry }

/**
 * Build the ledger entry an intent resolves to.
 * @param intent - the intent being resolved.
 * @param outcome - result the running host reached.
 * @param observation - what the running host observed.
 * @returns the entry to append.
 */
export function entryOf(
  intent: SwitchIntent,
  outcome: LedgerEntry['result'],
  observation: LedgerEntry['healthGate'],
  rollbackTo: string | null,
): LedgerEntry {
  return {
    ts: new Date().toISOString(),
    device: intent.device,
    releaseSetId: intent.target.id,
    fromReleaseSetId: intent.previous?.id ?? null,
    actor: intent.actor,
    manifestSha256: intent.manifestSha256,
    profileSha256: intent.profileSha256,
    filteredPlugins: intent.filteredPlugins,
    healthGate: observation,
    result: outcome,
    rollbackTo,
    durationMs: 0,
    logPath: intent.logPath,
  }
}

/**
 * Build the ledger entry for a target whose observation failed the gate.
 *
 * A rollback is recorded twice: this entry keeps the target's own failed
 * criteria, and the entry the rollback start appends says where the device
 * ended up. One entry alone cannot answer both "why did it go back" and "where
 * is it now".
 * @param intent - the intent whose target failed.
 * @param observation - the failed observation of the target.
 * @returns the `failed` entry for the target.
 */
export function failedEntryOf(intent: SwitchIntent, observation: LedgerEntry['healthGate']): LedgerEntry {
  return entryOf(intent, 'failed', observation, null)
}

/**
 * Decide what the restarted host does, given what it sees.
 *
 * A failed target with somewhere to go rewrites the intent as a rollback and
 * stops there; the restart that follows judges the device again. A rollback
 * that also fails ends as `failed` rather than trying once more, because a
 * device whose previous set does not boot has nothing left to fall back to and
 * must not keep restarting on its own.
 * @param intent - the pending intent.
 * @param healthy - whether the six gate criteria held for what is running now.
 * @param observation - the observation behind that judgement.
 * @returns the decision, and the entry to append when it is terminal.
 */
export function decideAfterProbe(
  intent: SwitchIntent,
  healthy: boolean,
  observation: LedgerEntry['healthGate'],
): IntentDecision {
  if (intent.phase === 'rollback') {
    return healthy
      ? { kind: 'commit', entry: entryOf(intent, 'rolled-back', observation, intent.previous?.id ?? null) }
      : { kind: 'failed', entry: entryOf(intent, 'failed', observation, null) }
  }
  if (healthy) return { kind: 'commit', entry: entryOf(intent, 'committed', observation, null) }
  if (intent.previous !== null) return { kind: 'rollback', intent: { ...intent, phase: 'rollback' } }
  return { kind: 'failed', entry: entryOf(intent, 'failed', observation, null) }
}
