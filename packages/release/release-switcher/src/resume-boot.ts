/**
 * Finishing a pending switch at startup.
 *
 * The start that follows a switch is the only one that can judge it, so every
 * start begins by asking whether an intent is waiting. A healthy target is
 * committed, a failed target with somewhere to go rewrites the intent as a
 * rollback and restarts again, and a rollback that also fails ends as `failed`
 * rather than trying once more. The intent file is the only state that survives
 * the restart, and it is cleared on every terminal outcome.
 *
 * @module @deepseek-ai/dsh-release-switcher/resume-boot
 */

import type { LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import { failedEntryOf, runningTarget, type IntentTarget, type SwitchIntent } from './intent.ts'
import { resumeIntent, type ResumePorts } from './resume.ts'

/** Host effects finishing a pending switch needs, on top of the judgement ports. */
export interface ResumeBootPorts extends ResumePorts {
  /** Persist the rollback intent before the restart it causes. */
  writeIntent(intent: SwitchIntent): Promise<void>
  /** Remove the intent once the outcome is on disk. */
  clearIntent(): Promise<void>
  /** Whether the unit already starts the set this intent names. */
  pinnedTo(target: IntentTarget): Promise<boolean>
  /** One-line human log of what happened. */
  log(message: string): void
}

/** What this start did about a pending switch. */
export type ResumeBootOutcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'reapplying' }
  | { readonly kind: 'committed'; readonly entry: LedgerEntry }
  | { readonly kind: 'failed'; readonly entry: LedgerEntry }
  | { readonly kind: 'rolling-back' }

/**
 * Finish a switch this start inherited, if any.
 *
 * The rollback is started here rather than inside the judgement because the
 * judgement must stay a pure decision: it says "this set did not come up, go
 * back", and the caller owns the two effects that answer it. The ledger entry
 * for the rollback is written by the start that actually observes the previous
 * set booting, so a device that dies during the rollback keeps the intent.
 * @param intent - the pending intent, or `null` when this start is ordinary.
 * @param ports - probe, activation, restart, the ledger sink, and the intent file.
 * @returns what this start did, for the one startup log line.
 */
export async function resumeOnStartup(
  intent: SwitchIntent | null,
  ports: ResumeBootPorts,
): Promise<ResumeBootOutcome> {
  if (intent === null) return { kind: 'idle' }
  const running = runningTarget(intent)
  // The unit is the only thing that decides which build starts, so a start that
  // finds the unit pointing elsewhere must pin it before judging: otherwise the
  // observation describes a set the intent never asked about, and a rolled-back
  // device could be judged, and recorded, as the target it did not run.
  if (!await ports.pinnedTo(running)) {
    ports.log(`release switch: unit does not start ${running.id}; pinning it before judging`)
    await ports.activate(running)
    await ports.restart()
    return { kind: 'reapplying' }
  }
  const { decision, entry, observation } = await resumeIntent(intent, ports)
  if (decision.kind === 'rollback') {
    // The target's own failed criteria are recorded before the rollback restart:
    // the entry the next start writes says where the device ended up, and one
    // entry cannot answer both questions.
    await ports.append(failedEntryOf(intent, observation))
    const rollback = decision.intent
    await ports.writeIntent(rollback)
    const target: IntentTarget = rollback.previous ?? rollback.target
    ports.log(`release switch to ${intent.target.id} failed the gate; rolling back to ${target.id}`)
    await ports.activate(target)
    await ports.restart()
    return { kind: 'rolling-back' }
  }
  if (entry === null) throw new Error(`resume of ${intent.target.id} reached ${decision.kind} without a ledger entry`)
  await ports.clearIntent()
  ports.log(decision.kind === 'commit'
    ? `release switch to ${intent.target.id} committed (${decision.entry.result})`
    : `release switch to ${intent.target.id} failed the gate with no set to return to`)
  return decision.kind === 'commit' ? { kind: 'committed', entry } : { kind: 'failed', entry }
}
