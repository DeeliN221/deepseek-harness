/** What a panel may conclude from one poll of the status route while a switch restarts the host. */

/** The part of the status route a poll decision reads. */
export interface PollObservation {
  /** Set the host reports running now. */
  readonly current: string | null
  /** The pending switch, or `null` when the host is not mid-switch. */
  readonly pending: { readonly phase: string } | null
}

/** Everything one poll decision needs. */
export interface PollInput {
  /** Latest answer, or `null` when the request failed. */
  readonly status: PollObservation | null
  /** Set the switch is moving to. */
  readonly target: string
  /** Whether the request was accepted, by its 202 or by the restart cutting it off. */
  readonly accepted: boolean
  /** Whether any answer so far showed the switch still pending. */
  readonly sawPending: boolean
  /** Milliseconds since the request was sent. */
  readonly elapsedMs: number
  /** How long the panel waits before it stops polling. */
  readonly waitMs: number
}

/** What the panel does after one poll. */
export type PollDecision =
  | 'wait'
  | 'done'
  | 'not-taken'
  | 'stalled'
  | 'timeout'

/**
 * How long a request may take to become visible as pending before the panel stops
 * treating a quiet answer as proof that nothing happened.
 *
 * The intent is written before the 202 leaves the host, so a quiet answer usually
 * means the switch already finished. A slow disk or a restart in flight can still
 * answer from a host that has not written the intent yet, and calling that
 * "not taken" would contradict a switch that then happens.
 */
export const SETTLE_MS = 5_000

/**
 * Decide what one poll means.
 *
 * The running set is checked before the deadline: a switch that finished exactly
 * when the wait ran out did finish. A pending intent at the deadline is reported
 * as stalled rather than timed out, because the host is answering and the intent
 * is what needs attention.
 * @param input - latest observation and the state accumulated by earlier polls.
 * @returns the decision; anything but `wait` ends the polling.
 */
export function decidePoll(input: PollInput): PollDecision {
  const expired = input.elapsedMs >= input.waitMs
  if (input.status === null) return expired ? 'timeout' : 'wait'
  if (input.status.current === input.target && input.status.pending === null) return 'done'
  if (input.status.pending !== null) return expired ? 'stalled' : 'wait'
  if (input.accepted && (input.sawPending || input.elapsedMs >= SETTLE_MS)) return 'not-taken'
  return expired ? 'timeout' : 'wait'
}
