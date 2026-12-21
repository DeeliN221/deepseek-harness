/**
 * Host-side vocabulary of the goal domain: live views, durable change
 * payloads, message attribution, replay folds, and the scoped `goal/changed`
 * event. Kept separate from ./types.ts (the pure client-safe outlet) because
 * these declarations pull dsh-agent, dsh-llm, and cordis into the program —
 * the one-program-per-side layout forbids that on client aggregates.
 * @module @deepseek-ai/dsh-goal
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  GoalId,
  GoalNightHandoffInput,
  GoalNightPolicy,
  GoalNightState,
  GoalNightSkipKind,
  GoalNightStopReason,
  GoalRef,
  GoalSnapshot,
  GoalView,
  NightRunId,
} from './types.ts'

/** Goal state-changing verbs recorded in the durable source change. */
export type GoalOperation =
  | 'create'
  | 'edit'
  | 'pause'
  | 'resume'
  | 'complete'
  | 'block'
  | 'clear'

/** Full-snapshot goal mutation committed by a durable `goal/change` event. */
export interface GoalSnapshotChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: Exclude<GoalOperation, 'clear'>
  readonly goal: GoalSnapshot
  readonly roundsStarted: number
  readonly createdAt: number
  readonly updatedAt: number
}

/** Tombstone retained when the current goal is cleared. */
export interface GoalClearChangeMeta {
  readonly kind: 'goal/change'
  readonly version: 1
  readonly operation: 'clear'
  readonly cleared: GoalRef
  readonly clearedAt: number
}

/** Durable change union carried by the goal domain's own session event. */
export type GoalChangeMeta = GoalSnapshotChangeMeta | GoalClearChangeMeta

/** Operation carried by one durable `goal/night` session event. */
export type GoalNightOperation = 'declare' | 'skip' | 'handoff'

/** One skipped-action payload carried by a `goal/night` record. */
export interface GoalNightSkipPayload {
  /** Whether a user decision or a high-risk approval request was skipped. */
  readonly kind: GoalNightSkipKind
  /** Short identity of the skipped question or action. */
  readonly subject: string
  /** Why the action was skipped. */
  readonly reason: string
}

/** Declaration of one night-mode run for an exact current goal revision. */
export interface GoalNightDeclareMeta {
  readonly kind: 'goal/night'
  readonly version: 1
  readonly operation: 'declare'
  readonly nightId: NightRunId
  readonly goal: GoalRef
  readonly policy: GoalNightPolicy
  readonly declaredAt: number
}

/** Record of one action automatically skipped during a night run. */
export interface GoalNightSkipMeta {
  readonly kind: 'goal/night'
  readonly version: 1
  readonly operation: 'skip'
  readonly nightId: NightRunId
  readonly goal: GoalRef
  readonly skip: GoalNightSkipPayload
  readonly at: number
}

/** Morning handoff written when a night run stops. */
export interface GoalNightHandoffMeta {
  readonly kind: 'goal/night'
  readonly version: 1
  readonly operation: 'handoff'
  readonly nightId: NightRunId
  readonly goal: GoalRef
  readonly reason: GoalNightStopReason
  readonly handoff: GoalNightHandoffInput & { readonly resumePosition: string }
  readonly roundsStarted: number
  readonly tokensUsed: number
  readonly at: number
}

/** Durable night-mode record union carried by the `goal/night` session event. */
export type GoalNightChangeMeta = GoalNightDeclareMeta | GoalNightSkipMeta | GoalNightHandoffMeta

/** Message attribution for admitted continuation rounds. */
export interface GoalMessageSource {
  readonly kind: 'goal'
  readonly goalId: GoalId
  readonly revision: number
  /** Positive admitted continuation round. */
  readonly round: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    goal: GoalMessageSource
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Complete post-mutation goal state or clear tombstone.
     */
    'goal/change': GoalChangeMeta
    /**
     * Durable night-mode declaration, skipped-action record, or morning handoff.
     * Requires the current goal's exact identity and the current night run id.
     */
    'goal/night': GoalNightChangeMeta
  }
}

/** Pure replay fold of durable goal facts. */
export interface FoldedGoal {
  /** Current goal, absent after a clear or before the first create. */
  readonly goal?: GoalSnapshot
  /** Highest admitted round for the current goal. */
  readonly roundsStarted: number
  /** Current goal creation time, absent without a current goal. */
  readonly createdAt?: number
  /** Current goal mutation time, absent without a current goal. */
  readonly updatedAt?: number
  /** Latest mutation ref, including a clear tombstone. */
  readonly lastRef?: GoalRef
  /** Current night-mode run state, absent before declaration and after clear or goal replacement. */
  readonly night?: GoalNightState
}

/** Live notification after one durable goal mutation commits. */
export interface GoalChanged {
  readonly operation: GoalOperation
  readonly ref: GoalRef
  /** Absent for a clear tombstone. */
  readonly goal?: GoalView
}

/** Stable error codes for rejected goal reads and mutations. */
export type GoalErrorCode =
  | 'GOAL_AGENT_NOT_LIVE'
  | 'GOAL_NOT_FOUND'
  | 'GOAL_ALREADY_EXISTS'
  | 'GOAL_STALE_REVISION'
  | 'GOAL_INVALID_OBJECTIVE'
  | 'GOAL_INVALID_MAX_ROUNDS'
  | 'GOAL_INVALID_BLOCK_REASON'
  | 'GOAL_INVALID_EDIT'
  | 'GOAL_INVALID_TRANSITION'
  | 'GOAL_STATE_CORRUPT'
  | 'GOAL_INVALID_NIGHT_POLICY'
  | 'GOAL_INVALID_NIGHT_HANDOFF'
  | 'GOAL_NIGHT_UNAVAILABLE'
  | 'GOAL_NIGHT_STALE'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Goal mutation accepted by one live agent. The matching `goal/change`
     * session event has already committed. Listener failures are contained.
     * Scope-filtered dispatch (`@deepseek-ai/dsh-scope`): agent-scoped listeners receive only that agent.
     * @param payload.agent - agent whose session owns the goal.
     * @param payload.change - fresh current projection or clear tombstone.
     * @mode emit
     */
    'goal/changed'(this: import('@deepseek-ai/dsh-scope').Scoped<Agent>, payload: { agent: Agent; change: GoalChanged }): void
  }
}
