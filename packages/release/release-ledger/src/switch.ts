/** Running one switch as a transaction: activate, restart, judge, roll back. @module @deepseek-ai/dsh-release-ledger/switch */

import { describeVerdict, evaluateGate, type GateVerdict } from './health.ts'
import { filteredPlugins } from './release-set.ts'
import type { DeviceAllowlist, HealthGateObservation, LedgerEntry, ReleaseSet, SwitchActor, SwitchResult } from './types.ts'

/** A set and the directory it is installed under. */
export interface SwitchTarget {
  /** Identity of the set in that directory. */
  readonly id: string
  /** Absolute directory the process must run from. */
  readonly setRoot: string
}

/** The effects a switch needs from the host it runs on. */
export interface SwitchRuntime {
  /**
   * Point the device at a set and make that change durable.
   *
   * Called once per attempt. It must either fully take effect or leave the
   * previous target in place; a half-written unit is what makes both versions
   * unbootable, so the caller cannot recover from it here.
   */
  activate(target: SwitchTarget): Promise<void>
  /** Restart the host process so the activation takes effect. */
  restart(): Promise<void>
  /** Observe the running host: version, port, process path, plugins, upload, bundles. */
  probe(target: SwitchTarget): Promise<HealthGateObservation>
  /** Current instant, injected so a test can pin the ledger timestamp. */
  now(): Date
}

/** Everything one switch needs besides the runtime. */
export interface SwitchPlan {
  /** Device the switch runs on. */
  readonly device: string
  /** Who asked for it. */
  readonly actor: SwitchActor
  /** Set to switch to. */
  readonly set: ReleaseSet
  /** Directory the set is installed under. */
  readonly setRoot: string
  /** The set to return to when the new one does not come up, or `null` on a first switch. */
  readonly previous: SwitchTarget | null
  /** This device's filter over the set's roster. */
  readonly allowlist: DeviceAllowlist
  /** Path to the captured switch log, or `null`. */
  readonly logPath?: string | null
}

/** Result of one switch attempt. */
export interface SwitchOutcome {
  /** The ledger entry describing the attempt. */
  readonly entry: LedgerEntry
  /** The gate verdict on the target set. */
  readonly verdict: GateVerdict
  /** Whether a rollback was performed. */
  readonly rolledBack: boolean
}

/**
 * Perform one switch and leave a ledger entry describing how it ended.
 *
 * The rollback restores the process, not the world: pointing back and
 * restarting proves the previous set's host comes up again, not that its data
 * survived whatever the new set wrote. A caller that needs that guarantee has
 * to snapshot the data directory as well, which is why this function reports
 * `rolledBack` separately from the verdict.
 * @param plan - what to switch to, from what, and under which allowlist.
 * @param runtime - host effects: activate, restart, probe, clock.
 * @param append - sink for the ledger entry, awaited before returning.
 * @returns the entry, the target's verdict, and whether a rollback ran.
 */
export async function performSwitch(
  plan: SwitchPlan,
  runtime: SwitchRuntime,
  append: (entry: LedgerEntry) => Promise<void>,
): Promise<SwitchOutcome> {
  const startedAt = runtime.now()
  const filtered = filteredPlugins(plan.set, plan.allowlist)
  const target: SwitchTarget = { id: plan.set.id, setRoot: plan.setRoot }

  await runtime.activate(target)
  await runtime.restart()
  const observation = await runtime.probe(target)
  const verdict = evaluateGate(plan.set, observation, plan.setRoot)

  let result: SwitchResult
  let rollbackTo: string | null = null
  let rolledBack = false
  if (verdict.pass) {
    result = 'committed'
  } else if (plan.previous === null) {
    result = 'failed'
  } else {
    try {
      await runtime.activate(plan.previous)
      await runtime.restart()
      await runtime.probe(plan.previous)
      rollbackTo = plan.previous.id
      rolledBack = true
      result = 'rolled-back'
    } catch {
      result = 'failed'
    }
  }

  const entry: LedgerEntry = {
    ts: startedAt.toISOString(),
    device: plan.device,
    releaseSetId: plan.set.id,
    fromReleaseSetId: plan.previous?.id ?? null,
    actor: plan.actor,
    manifestSha256: plan.set.manifestSha256,
    profileSha256: plan.set.profileSha256,
    filteredPlugins: filtered,
    healthGate: observation,
    result,
    rollbackTo,
    durationMs: Math.max(0, runtime.now().getTime() - startedAt.getTime()),
    logPath: plan.logPath ?? null,
  }
  await append(entry)
  if (!verdict.pass) {
    throw Object.assign(new Error(describeVerdict(verdict)), { entry, verdict, rolledBack })
  }
  return { entry, verdict, rolledBack }
}
