/** Finishing a switch in the process the switch restarted into. @module @deepseek-ai/dsh-release-switcher/resume */

import {
  evaluateGate,
  loadSet,
  type GateVerdict,
  type HealthGateObservation,
  type LedgerEntry,
} from '@deepseek-ai/dsh-release-ledger'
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
  /** What the probe saw, so a caller can record the failure of a target it rolls back. */
  readonly observation: HealthGateObservation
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
  // The set that is running is the one being judged: during a rollback that is
  // the previous set, whose version the intent does not carry. A set whose
  // descriptor cannot be read fails the gate outright — falling back to the
  // intent's own fields would compare the target's version with itself and let
  // an unreadable installation pass.
  const judged = await loadSet(running.setRoot).catch(() => null)
  const observation = await ports.probe()
  const verdict: GateVerdict = judged === null
    ? { pass: false, checks: [], failures: [] }
    : evaluateGate(judged, observation, running.setRoot)
  const decision = decideAfterProbe(intent, verdict.pass, observation)
  if (decision.kind === 'rollback') return { decision, entry: null, observation }
  await ports.append(decision.entry)
  return { decision, entry: decision.entry, observation }
}
