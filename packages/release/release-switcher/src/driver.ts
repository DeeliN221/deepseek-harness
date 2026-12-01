/**
 * Applying a recorded switch: pin the unit at the target, then restart into it.
 *
 * The request that asked for a switch cannot wait for the switch: the restart it
 * causes kills the process that would answer. So the request records an intent
 * and this module performs the two device effects that must happen before the
 * new process can judge the result. A failure here is terminal: nothing was
 * restarted, so there is no new process to judge and the ledger records the
 * refusal instead.
 *
 * @module @deepseek-ai/dsh-release-switcher/driver
 */

import type { HealthGateObservation, LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import type { IntentTarget, SwitchIntent } from './intent.ts'

/** Host effects applying one recorded intent needs. */
export interface DriverPorts {
  /** Point the unit at a set and make that durable. */
  activate(target: IntentTarget): Promise<void>
  /** Restart the host so the activation takes effect. */
  restart(): Promise<void>
  /** Append one ledger entry. */
  append(entry: LedgerEntry): Promise<void>
  /** Remove the intent once it has a terminal outcome. */
  clear(): Promise<void>
  /** Put the unit back the way it was before activation, best effort. */
  undo?: () => Promise<void>
  /** Persist an intent, used to queue the recovery a failed undo leaves necessary. */
  writeIntent?: (intent: SwitchIntent) => Promise<void>
  /** Clock, injected so a test can pin timestamps. */
  now?: () => Date
  /** One-line human log of what happened. */
  log?: (message: string) => void
}

/** How applying a recorded intent ended. */
export type DriverResult =
  | { readonly kind: 'applied' }
  | { readonly kind: 'refused'; readonly entry: LedgerEntry; readonly reason: string }

/**
 * An observation for a switch that never got to observe anything.
 *
 * The five device criteria are `false` because none of them was checked: writing
 * `true` on a path that did not run would let a refused switch read like a
 * healthy one in the history.
 * @param version - the version the intent wanted.
 * @returns an observation with every criterion unmet.
 */
function nothingObserved(version: string): HealthGateObservation {
  return {
    version,
    localPort401: false,
    processPath: '',
    requiredPluginsActive: false,
    imageUploadOk: false,
    clientBundlesOk: false,
  }
}

/**
 * Build the ledger entry for a switch refused before it restarted.
 * @param intent - the intent that could not be applied.
 * @param startedAt - when applying began.
 * @param now - the finished instant.
 * @returns a `failed` entry naming what the device kept running.
 */
function refusedEntry(intent: SwitchIntent, startedAt: Date, now: Date): LedgerEntry {
  return {
    ts: startedAt.toISOString(),
    device: intent.device,
    releaseSetId: intent.target.id,
    fromReleaseSetId: intent.previous?.id ?? null,
    actor: intent.actor,
    manifestSha256: intent.manifestSha256,
    profileSha256: intent.profileSha256,
    filteredPlugins: intent.filteredPlugins,
    healthGate: nothingObserved(intent.targetVersion),
    result: 'failed',
    rollbackTo: null,
    durationMs: Math.max(0, now.getTime() - startedAt.getTime()),
    logPath: intent.logPath,
  }
}

/**
 * Reason text of a rejected host effect.
 * @param error - whatever the effect threw.
 * @returns its message, or a placeholder when it carried none.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Apply one recorded switch.
 *
 * Activation runs first and a refusal stops there: restarting into a set whose
 * unit write did not verify is what turns a refused switch into an unbootable
 * device. The intent is cleared only after its outcome is on disk, so a crash in
 * between leaves a recorded failure rather than an unexplained retry.
 * @param intent - the switch to apply.
 * @param ports - activation, restart, the ledger sink, and the intent file.
 * @returns whether the host was restarted into the target.
 */
export async function applySwitch(intent: SwitchIntent, ports: DriverPorts): Promise<DriverResult> {
  const now = ports.now ?? ((): Date => new Date())
  const startedAt = now()
  try {
    await ports.activate(intent.target)
  } catch (error) {
    const entry = refusedEntry(intent, startedAt, now())
    await ports.append(entry)
    await ports.clear()
    const reason = `activation refused: ${reasonOf(error)}`
    ports.log?.(`release switch to ${intent.target.id} not applied: ${reason}`)
    return { kind: 'refused', entry, reason }
  }
  try {
    await ports.restart()
    return { kind: 'applied' }
  } catch (error) {
    // The unit is already pinned at the target by now. A restart that failed
    // must not leave it there: the next unrelated restart would move the device
    // to a set no ledger entry ever judged.
    let reason = `restart refused: ${reasonOf(error)}`
    let recovered = true
    if (ports.undo !== undefined) {
      try {
        await ports.undo()
      } catch (undoError) {
        recovered = false
        reason += `; the unit could not be put back: ${reasonOf(undoError)}`
      }
    }
    const entry = refusedEntry(intent, startedAt, now())
    await ports.append(entry)
    if (recovered || intent.previous === null || ports.writeIntent === undefined) {
      // Nothing left that a later start could repair, or nothing to repair to.
      await ports.clear()
    } else {
      // The unit still runs the target while the ledger says it failed. Queue the
      // rollback here so the next start points the unit back and judges that,
      // instead of moving the device on an unrelated restart.
      await ports.writeIntent({ ...intent, phase: 'rollback' })
      reason += '; a rollback is queued for the next start'
    }
    ports.log?.(`release switch to ${intent.target.id} not applied: ${reason}`)
    return { kind: 'refused', entry, reason }
  }
}
