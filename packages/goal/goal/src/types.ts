/**
 * Pure types of the goal domain: the ONE home of the `goal` projection-key
 * declaration plus the durable payload vocabulary it carries, free of this
 * package's host-side imports (cordis events, dsh-agent, dsh-llm, the
 * service). Two namespace projections serve it — `./types` for host
 * consumers, `./client` (the browser half-entry's re-export) for client
 * aggregates — with zero content duplication. Host-coupled domain
 * vocabulary (message sources, events, fold shapes) lives in ./domain.ts.
 *
 * @module @deepseek-ai/dsh-goal/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Identifies one goal across its durable revisions. */
export type GoalId = Branded<'GoalId'>

/** Identifies one declared night-mode run across its durable records. */
export type NightRunId = Branded<'NightRunId'>

/** Compare-and-set identity for one exact goal revision. */
export interface GoalRef {
  /** Stable goal identity. */
  readonly id: GoalId
  /** Positive revision; every durable mutation increments it. */
  readonly revision: number
}

/**
 * Night-mode limits attached to one goal. The goal's `maxGoalRounds` is the
 * round budget; this policy adds the wall-clock deadline, the wrap-up reserve,
 * and an optional cumulative token budget.
 */
export interface GoalNightPolicy {
  /** Epoch milliseconds at which the night run stops and writes its handoff. */
  readonly deadlineAt: number
  /** Positive milliseconds before `deadlineAt` reserved for wrap-up instead of new work. */
  readonly wrapUpReserveMs: number
  /** Optional positive cumulative provider-reported token budget for the run. */
  readonly maxTokens?: number
}

/** Classification of an action automatically skipped during a night run. */
export type GoalNightSkipKind = 'decision' | 'high-risk'

/** One action skipped instead of waiting for a human during a night run. */
export interface GoalNightSkip {
  /** Epoch milliseconds of the skip record. */
  readonly at: number
  /** Whether a user decision or a high-risk approval request was skipped. */
  readonly kind: GoalNightSkipKind
  /** Short identity of the skipped question or action. */
  readonly subject: string
  /** Why the action was skipped. */
  readonly reason: string
}

/** Why a night run stopped and wrote its morning handoff. */
export type GoalNightStopReason = 'deadline' | 'round-limit' | 'token-limit' | 'handoff'

/** Model-supplied morning-handoff content; resume position is service-derived. */
export interface GoalNightHandoffInput {
  /** Concrete items completed before the stop. */
  readonly completed: readonly string[]
  /** Concrete items still unfinished at the stop. */
  readonly unfinished: readonly string[]
  /** Concrete risks or caveats for the next session. */
  readonly risks: readonly string[]
}

/** Fixed morning-handoff content written when a night run stops. */
export interface GoalNightHandoff extends GoalNightHandoffInput {
  /** Concrete place to resume from: session, goal revision, and round. */
  readonly resumePosition: string
}

/** Durable morning handoff with the facts of its stop. */
export interface GoalNightHandoffRecord extends GoalNightHandoff {
  /** Why the night run stopped. */
  readonly reason: GoalNightStopReason
  /** Admitted goal rounds at the stop. */
  readonly roundsStarted: number
  /** Provider-reported tokens used by the run at the stop. */
  readonly tokensUsed: number
  /** Epoch milliseconds of the handoff record. */
  readonly at: number
  /** Goal revision the handoff was recorded against before the stop paused the goal. */
  readonly goalRevision: number
}

/** Durable night-mode run state derived from the session log. */
export interface GoalNightState {
  /** Run identity used to fence records from an earlier declaration. */
  readonly nightId: NightRunId
  /** Goal identity the run belongs to. */
  readonly goalId: GoalId
  /** Declared limits. */
  readonly policy: GoalNightPolicy
  /** Epoch milliseconds of the declaration. */
  readonly declaredAt: number
  /** Skipped actions recorded so far, in commit order. */
  readonly skips: readonly GoalNightSkip[]
  /** Provider-reported tokens counted since the declaration. */
  readonly tokensUsed: number
  /** Present once the run wrote its morning handoff. */
  readonly handoff?: GoalNightHandoffRecord
  /** Epoch milliseconds of the latest night record. */
  readonly lastAt: number
}

/** Detached public night-mode view carried by {@link GoalView}. */
export interface GoalNightView {
  /** Run identity used to fence records from an earlier declaration. */
  readonly nightId: NightRunId
  /** Declared limits. */
  readonly policy: GoalNightPolicy
  /** Epoch milliseconds of the declaration. */
  readonly declaredAt: number
  /** Skipped actions recorded so far, in commit order. */
  readonly skips: readonly GoalNightSkip[]
  /** Provider-reported tokens counted since the declaration. */
  readonly tokensUsed: number
  /** Present once the run wrote its morning handoff. */
  readonly handoff?: GoalNightHandoffRecord
}

/** Request recording one automatically skipped action for an exact night run. */
export interface RecordGoalNightSkipRequest {
  /** Exact night run identity from the current goal view. */
  readonly nightId: NightRunId
  /** Whether a user decision or a high-risk approval request was skipped. */
  readonly kind: GoalNightSkipKind
  /** Short identity of the skipped question or action. */
  readonly subject: string
  /** Why the action was skipped. */
  readonly reason: string
}

/** Request stopping a night run, writing its morning handoff, and pausing the goal. */
export interface EndGoalNightRequest {
  /** Exact night run identity from the current goal view. */
  readonly nightId: NightRunId
  /** Why the night run is stopping. */
  readonly reason: GoalNightStopReason
  /** Model-supplied handoff content; omitted content falls back to a generated handoff. */
  readonly handoff?: GoalNightHandoffInput
}

/** Input whose omitted round cap is resolved by the service configuration. */
export interface CreateGoalRequest {
  readonly objective: string
  readonly maxGoalRounds?: number
  /** Optional night-mode limits declared together with the new goal. */
  readonly night?: GoalNightPolicy
}

/** Wire-safe acknowledgement of one created goal. */
export interface CreateGoalResult {
  readonly ref: GoalRef
}

/** Fields changed by an edit; at least one must be present. */
export interface EditGoalRequest {
  readonly objective?: string
  readonly maxGoalRounds?: number
}

/** Durable continuation phase. Activation is process-local and separate. */
export type GoalPhase =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'complete'

/** Machine-routable and human-readable explanation for a blocked goal. */
export interface GoalBlockReason {
  /** Stable lower-kebab-case classification chosen by the blocking policy. */
  readonly code: string
  /** Non-empty explanation shown to humans and models. */
  readonly message: string
}

/** Full durable state written by every non-clear goal mutation. */
export interface GoalSnapshot extends GoalRef {
  /** Human-requested completion objective. */
  readonly objective: string
  /** Durable lifecycle phase. */
  readonly phase: GoalPhase
  /** Present exactly while `phase` is `blocked`. */
  readonly blockedReason?: GoalBlockReason
  /** Total admitted goal-round cap. */
  readonly maxGoalRounds: number
}

/** Whether this live process may automatically continue an active goal. */
export type GoalActivation = 'armed' | 'disarmed'

/** Live process-local activation update forwarded to UI clients. */
export interface GoalActivationChanged {
  /** Session whose live goal activation changed. */
  readonly sessionId: SessionId
  /** Current exact activation, absent when no goal is current. */
  readonly goal?: {
    /** Exact current goal identity. */
    readonly id: GoalId
    /** Exact current goal revision. */
    readonly revision: number
    /** Current process-local continuation state. */
    readonly activation: GoalActivation
  }
}

/** Current goal projection, including values derived from the session log. */
export interface GoalView extends GoalSnapshot {
  /** Highest admitted round number for this goal. */
  readonly roundsStarted: number
  /** Epoch milliseconds of the create mutation. */
  readonly createdAt: number
  /** Epoch milliseconds of the latest mutation. */
  readonly updatedAt: number
  /** Process-local continuation eligibility; never persisted. */
  readonly activation: GoalActivation
  /** Current night-mode run state when declared, absent after a clear or replacement goal. */
  readonly night?: GoalNightView
}

/**
 * The `goal` projection value: the current durable goal with its replay
 * counters, including admitted goal rounds.
 * Activation is process-local (never persisted) and deliberately absent —
 * the projection reflects durable phase only.
 */
export interface GoalProjection {
  /** Current durable goal snapshot (the CAS ref for mutations rides on it). */
  readonly goal: GoalSnapshot
  /** Highest admitted round number for this goal. */
  readonly roundsStarted: number
  /** Epoch milliseconds of the create mutation. */
  readonly createdAt: number
  /** Epoch milliseconds of the latest mutation. */
  readonly updatedAt: number
}

/** Strict checkpoint state used to derive the current goal client value. */
export interface GoalProjectionState {
  /** Latest valid current goal, or null before creation and after clear. */
  readonly current: GoalProjection | null
  /** Goal identities already created in this Session, retained to reject reuse. */
  readonly seenGoalIds: GoalId[]
  /** Current night-mode run state, or null before declaration and after clear. */
  readonly night: GoalNightState | null
  /** First strict replay failure, or null while the durable stream is valid. */
  readonly failure: string | null
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * The session's current goal and admitted-round count, or
     * `null` before the first create and after a clear tombstone.
     * `goal/change` supplies the whole lifecycle value; matching admitted
     * `user/message` events advance `roundsStarted`.
     */
    goal: GoalProjection | null
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Process-local goal activation changed for one session.
     * @mode emit
     * @param payload - session id and the exact current goal activation, or no goal after a clear.
     */
    'goal/activation-changed'(payload: GoalActivationChanged): void
  }
}
