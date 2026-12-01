/** Finishing a switch in the process the switch restarted into. @module @deepseek-ai/dsh-release-switcher/resume */

import { evaluateGate, type HealthGateObservation, type LedgerEntry, type ReleaseSet } from '@deepseek-ai/dsh-release-ledger'
import { decideAfterProbe, runningTarget, type IntentDecision, type SwitchIntent } from './intent.ts'

/** Host effects the resumed switch needs. */
export interface ResumePorts {
  /** Observe the running host. */
  probe(): Promise<HealthGateObservation>
  /** Point the unit at a set. */
  activate(target: { readonly id: string; readonly setRoot: string }): Promise<void>
  /** Restart so an activation takes effect. */
  restart(): Promise<void>
  /** Append one ledger entry. */
  append(entry: LedgerEntry): Promise<void>
}

/** What resuming one intent did. */
export interface ResumeResult {
  /** The decision the observation produced. */
  readonly decision: IntentDecision
  /** The entry appended, when the decision was terminal. */
  readonly entry: LedgerEntry | null
}

/**
 * Build the set a gate judges, from what the intent recorded.
 * @param intent - the pending intent.
 * @returns a set carrying only the fields the gate reads.
 */
function setOfIntent(intent: SwitchIntent): ReleaseSet {
  return {
    id: intent.target.id,
    version: intent.targetVersion,
    sourceCommit: '',
    manifestSha256: intent.manifestSha256,
    profileSha256: intent.profileSha256,
    plugins: [],
  }
}

/**
 * Finish a pending switch, or start the rollback it calls for.
 *
 * Called on every start where an intent exists, including the start that
 * follows a rollback: the same judgement then decides whether the device is
 * back where it came from. The decision is written to the ledger before any
 * further restart, so a crash between the two leaves a recorded outcome rather
 * than an unexplained one.
 * @param intent - the pending intent.
 * @param ports - probe, activation, restart and the ledger sink.
 * @returns the decision and, when terminal, the appended entry.
 */
export async function resumeIntent(intent: SwitchIntent, ports: ResumePorts): Promise<ResumeResult> {
  const running = runningTarget(intent)
  const observation = await ports.probe()
  const verdict = evaluateGate(setOfIntent(intent), observation, running.setRoot)
  const decision = decideAfterProbe(intent, verdict.pass, observation)
  if (decision.kind === 'rollback') return { decision, entry: null }
  await ports.append(decision.entry)
  return { decision, entry: decision.entry }
}
