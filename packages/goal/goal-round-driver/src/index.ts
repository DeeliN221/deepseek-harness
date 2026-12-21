/**
 * Same-session goal-round driver over public agent, session, and goal services.
 * @module @deepseek-ai/dsh-goal-round-driver
 */

import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {
  GoalMessageSource,
  GoalNightStopReason,
  GoalNightView,
  GoalRef,
  GoalView,
} from '@deepseek-ai/dsh-goal'
import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderGoalRoundPrompt } from './prompt.ts'
import {
  DEFAULT_TURN_GUARD_QUESTION,
  capDeterministicRetries,
  createTurnGuardState,
  guardStop,
  isDeterministicFailure,
  renderTurnGuardGuidance,
  renderTurnGuardPrompt,
  resetTurnGuard,
  turnGuardLimit,
} from './turn-guard.ts'
import type { TurnGuardState } from './turn-guard.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'turn-guard': { kind: 'turn-guard'; round: number }
  }
}

export { renderGoalRoundPrompt } from './prompt.ts'
export {
  DEFAULT_TURN_GUARD_QUESTION,
  DETERMINISTIC_FAILURE_CODES,
  DETERMINISTIC_TURN_GUARD_ROUNDS,
  capDeterministicRetries,
  createTurnGuardState,
  guardStop,
  isDeterministicFailure,
  renderTurnGuardGuidance,
  renderTurnGuardPrompt,
  resetTurnGuard,
  turnGuardLimit,
} from './turn-guard.ts'
export type { TurnGuardState, TurnGuardStatus } from './turn-guard.ts'

export const name = 'goal-round-driver'
export const inject = ['agents', 'goals', 'sessions', 'tools', 'systemPrompt']

/** Consecutive truncated model outputs tolerated before a goal gives up. */
const MAX_CONSECUTIVE_TRUNCATIONS = 3

/** Platform timer bound; longer night boundaries reschedule when it fires. */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Turn-end self-check policy; goal-round scheduling itself remains config-free. */
export interface Config {
  /** Enable the automatic turn-end self-check and its `turn_status` tool. */
  turnGuardEnabled?: boolean
  /** Maximum automatic self-check rounds admitted for one human request. */
  turnGuardMaxRounds?: number
  /** Question injected when a turn ends with work still in progress. */
  turnGuardQuestion?: string
}

/** Schemastery config for the turn-end self-check. */
export const Config: z<Config> = z.object({
  turnGuardEnabled: z.boolean().default(true),
  turnGuardMaxRounds: z.number().step(1).min(1).default(8),
  turnGuardQuestion: z.string().default(DEFAULT_TURN_GUARD_QUESTION),
})

/** Identity reserved before a goal continuation enters the agent inbox. */
interface RoundIdentity {
  readonly goalId: GoalRef['id']
  readonly revision: number
  readonly round: number
}

/** One queued, claimed, or admitted goal message retained until whole-agent quiescence. */
interface RoundAttempt extends RoundIdentity {
  readonly messageId: MessageId
  readonly content: ContentBlock[]
  phase: 'queued' | 'claimed' | 'admitted'
  cancelled: boolean
  stale: boolean
}

/** Serialized process-local scheduling state for one exact Agent lifecycle. */
interface DriverState {
  readonly agent: Agent
  attempt: RoundAttempt | undefined
  competingQueued: boolean
  needsCheckpoint: boolean
  requested: boolean
  run: Promise<void> | undefined
  stopping: boolean
  /** Consecutive turns ended by the model output limit, reset by any other end. */
  truncated: number
  /** A model configuration error suppresses self-checks until a human message is claimed. */
  guardSuppressed: boolean
  /** Turn-end self-check facts for the current human request. */
  readonly guard: TurnGuardState
  /** Process-local timers for the current night run's wrap-up boundary and deadline. */
  readonly nightTimers: NightTimers
  /** Recent approval asks indexed by request id, retained until their decisions. */
  readonly approvalAsks: Map<string, RecordedApprovalAsk>
  /** Whether a session-start edge still needs night reconciliation before continuation. */
  needsNightReconcile: boolean
}

/** Process-local night timer handles owned by one driver state. */
interface NightTimers {
  reserve: ReturnType<typeof setTimeout> | undefined
  deadline: ReturnType<typeof setTimeout> | undefined
}

/** One recorded approval ask awaiting its decision. */
interface RecordedApprovalAsk {
  readonly toolName: string
  readonly reason?: string
}

/** Whether a source identifies an automatic, positive-numbered goal round. */
function isGoalRoundSource(source: MessageSource): source is GoalMessageSource {
  return source.kind === 'goal' && source.round > 0
}

/** Compare a source to one reserved identity. */
function sameRound(source: GoalMessageSource, round: RoundIdentity): boolean {
  return source.goalId === round.goalId
    && source.revision === round.revision
    && source.round === round.round
}

/** Compare the complete queued record to the driver's reservation. */
function sameQueued(content: readonly ContentBlock[], source: MessageSource, attempt: RoundAttempt): boolean {
  return isGoalRoundSource(source) && sameRound(source, attempt) && isDeepStrictEqual(content, attempt.content)
}

/** Exact current ref for a view. */
function goalRef(goal: GoalView): GoalRef {
  return { id: goal.id, revision: goal.revision }
}

/** Human-readable unexpected values for logs. */
function renderThrown(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/** Install automatic same-session continuation and its race fences. */
export function apply(ctx: Context, config: Config = {}): void {
  const guard = {
    enabled: config.turnGuardEnabled ?? true,
    maxRounds: config.turnGuardMaxRounds ?? 8,
    question: config.turnGuardQuestion ?? DEFAULT_TURN_GUARD_QUESTION,
  }
  const states = new Map<Agent, DriverState>()
  // Releases drivers still joining subagents when the plugin unloads.
  const unloading = Promise.withResolvers<void>()

  /** Create state for an exact currently live agent. */
  function stateFor(agent: Agent): DriverState {
    const existing = states.get(agent)
    if (existing !== undefined) return existing
    const state: DriverState = {
      agent,
      attempt: undefined,
      competingQueued: false,
      needsCheckpoint: false,
      requested: false,
      run: undefined,
      stopping: false,
      truncated: 0,
      guardSuppressed: false,
      guard: createTurnGuardState(),
      nightTimers: { reserve: undefined, deadline: undefined },
      approvalAsks: new Map(),
      needsNightReconcile: false,
    }
    states.set(agent, state)
    return state
  }

  /** Read only when the exact Agent remains live. */
  function currentGoal(state: DriverState): GoalView | undefined {
    if (ctx.agents.get(state.agent.id) !== state.agent) return undefined
    return ctx.goals.get(state.agent)
  }

  /** Whether a goal may receive automatic rounds. */
  function drivable(goal: GoalView | undefined): goal is GoalView {
    return goal !== undefined && goal.phase === 'active' && goal.activation === 'armed'
  }

  /** Whether this exact lifecycle is quiescent with no competing prompt. */
  function readyToDrive(state: DriverState): boolean {
    return ctx.fiber.state === FiberState.ACTIVE
      && !state.stopping
      && ctx.agents.get(state.agent.id) === state.agent
      && state.agent.status === 'idle'
      && !state.competingQueued
  }

  /** Recheck every condition that an awaited checkpoint may have changed. */
  function readyAfterCheckpoint(state: DriverState): boolean {
    return readyToDrive(state) && !state.needsCheckpoint
  }

  /** Whether this exact agent is a delegated subagent rather than the session root. */
  function delegated(agent: Agent): boolean {
    return agent.session.header.origin === 'subagent'
  }

  /**
   * The open night view for this exact armed active goal, if any. An active
   * goal whose handoff is already recorded but whose pause has not yet
   * committed is also open so recovery finishes the stop.
   */
  function openNight(goal: GoalView | undefined): GoalNightView | undefined {
    if (goal === undefined || goal.phase !== 'active' || goal.activation !== 'armed') return undefined
    const night = goal.night
    if (night === undefined) return undefined
    if (night.handoff !== undefined && goal.revision !== night.handoff.goalRevision) return undefined
    return night
  }

  /** The first reached night limit, if any. */
  function nightStopReason(goal: GoalView, night: GoalNightView, now: number): GoalNightStopReason | undefined {
    if (now >= night.policy.deadlineAt) return 'deadline'
    if (goal.roundsStarted >= goal.maxGoalRounds) return 'round-limit'
    if (night.policy.maxTokens !== undefined && night.tokensUsed >= night.policy.maxTokens) return 'token-limit'
    return undefined
  }

  /** Drop both scheduled night boundaries for one lifecycle. */
  function clearNightTimers(state: DriverState): void {
    if (state.nightTimers.reserve !== undefined) {
      clearTimeout(state.nightTimers.reserve)
      state.nightTimers.reserve = undefined
    }
    if (state.nightTimers.deadline !== undefined) {
      clearTimeout(state.nightTimers.deadline)
      state.nightTimers.deadline = undefined
    }
  }

  /** End the current night run and record why, logging any stale-state failure. */
  function endOpenNight(state: DriverState, goal: GoalView, night: GoalNightView, reason: GoalNightStopReason): void {
    try {
      ctx.goals.endNight(state.agent, goalRef(goal), { nightId: night.nightId, reason })
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not end night run for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
    }
  }

  /** Pause an active goal whose recorded handoff stopped at an interrupted pause. */
  function finishInterruptedNightStop(state: DriverState, goal: GoalView): void {
    try {
      ctx.goals.pause(state.agent, goalRef(goal))
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not pause stopped night goal for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
    }
  }

  /** Schedule the wrap-up boundary and hard deadline for the current night run. */
  function syncNightTimers(state: DriverState): void {
    clearNightTimers(state)
    if (state.stopping || ctx.fiber.state !== FiberState.ACTIVE) return
    if (ctx.agents.get(state.agent.id) !== state.agent) return
    let goal: GoalView | undefined
    try {
      goal = currentGoal(state)
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not read goal for night timers on agent "${state.agent.id}": ${renderThrown(error)}`)
      return
    }
    const night = openNight(goal)
    if (night === undefined || night.handoff !== undefined) return
    const now = Date.now()
    const { deadlineAt, wrapUpReserveMs } = night.policy
    const reserveAt = deadlineAt - wrapUpReserveMs
    if (reserveAt > now) {
      const timer = setTimeout(() => {
        state.nightTimers.reserve = undefined
        if (state.stopping) return
        requestDrive(state)
        syncNightTimers(state)
      }, Math.min(reserveAt - now, MAX_TIMER_DELAY_MS))
      timer.unref()
      state.nightTimers.reserve = timer
    }
    const deadlineTimer = setTimeout(() => {
      state.nightTimers.deadline = undefined
      if (state.stopping) return
      settleNight(state)
    }, Math.min(Math.max(0, deadlineAt - now), MAX_TIMER_DELAY_MS))
    deadlineTimer.unref()
    state.nightTimers.deadline = deadlineTimer
  }

  /** Enforce a reached deadline or budget even while a turn is running. */
  function settleNight(state: DriverState): void {
    if (state.stopping) return
    if (ctx.agents.get(state.agent.id) !== state.agent) return
    let goal: GoalView | undefined
    try {
      goal = currentGoal(state)
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not read goal while settling night run on agent "${state.agent.id}": ${renderThrown(error)}`)
      return
    }
    if (goal !== undefined && goal.phase === 'active' && goal.night !== undefined) {
      const night = goal.night
      if (night.handoff !== undefined && goal.revision === night.handoff.goalRevision) {
        finishInterruptedNightStop(state, goal)
      } else if (openNight(goal) !== undefined) {
        const reason = nightStopReason(goal, night, Date.now())
        if (reason !== undefined) endOpenNight(state, goal, night, reason)
      }
    }
    syncNightTimers(state)
  }

  /**
   * Reconcile a session-start, restart, or driver-reload edge for the current
   * goal: complete an interrupted stop, stop an expired run, or rearm a valid
   * night run by resuming it so pre-restart tasks hold stale revisions.
   */
  function reconcileNight(state: DriverState): void {
    if (state.stopping || !state.needsNightReconcile) return
    if (ctx.fiber.state !== FiberState.ACTIVE) return
    if (ctx.agents.get(state.agent.id) !== state.agent) return
    if (state.agent.status !== 'idle') return
    state.needsNightReconcile = false
    let goal: GoalView | undefined
    try {
      goal = currentGoal(state)
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not reconcile night run for agent "${state.agent.id}": ${renderThrown(error)}`)
      return
    }
    if (goal === undefined || goal.phase !== 'active' || goal.night === undefined) {
      syncNightTimers(state)
      return
    }
    const night = goal.night
    if (night.handoff !== undefined) {
      if (goal.revision === night.handoff.goalRevision) finishInterruptedNightStop(state, goal)
      syncNightTimers(state)
      requestDrive(state)
      return
    }
    const reason = nightStopReason(goal, night, Date.now())
    if (reason !== undefined) {
      endOpenNight(state, goal, night, reason)
      syncNightTimers(state)
      return
    }
    if (goal.activation === 'disarmed') {
      try {
        ctx.goals.resume(state.agent, goalRef(goal))
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: could not rearm night goal for agent "${state.agent.id}": ${renderThrown(error)}`)
        disarm(state)
        return
      }
    }
    syncNightTimers(state)
    requestDrive(state)
  }

  /** Schedule the session-start night reconciliation for one lifecycle. */
  function scheduleNightReconcile(state: DriverState): void {
    state.needsNightReconcile = true
    const waitActive = (): void => {
      if (state.stopping || !state.needsNightReconcile) return
      if (ctx.fiber.state !== FiberState.ACTIVE) {
        const timer = setTimeout(waitActive, 0)
        timer.unref()
        return
      }
      reconcileNight(state)
    }
    queueMicrotask(() => {
      if (state.stopping) return
      if (ctx.fiber.state === FiberState.ACTIVE) reconcileNight(state)
      else waitActive()
    })
  }

  /** Read the first question's short identity for a skip record. */
  function questionSubject(questions: readonly { readonly question: string }[]): string {
    const first = questions[0]?.question ?? 'question'
    return questions.length <= 1 ? first : `${first} (+${questions.length - 1} more)`
  }

  /** Queue one turn-end self-check prompt when a turn ends with work still open. */
  function maybeGuard(state: DriverState): void {
    if (!guard.enabled || state.stopping || state.guardSuppressed) return
    if (ctx.fiber.state !== FiberState.ACTIVE) return
    if (ctx.agents.get(state.agent.id) !== state.agent) return
    if (state.agent.status !== 'idle') return
    if (state.guard.pending || !state.guard.dirty) return
    if (guardStop(state.guard, guard.maxRounds)) return
    if (delegated(state.agent)) return
    // The Host `turn_status` tool and guidance reach only drivers that declared Host-tool support.
    if (!ctx.agents.supportsHostTools(state.agent)) return
    const goal = currentGoal(state)
    if (goal !== undefined) {
      // Active, paused, or blocked goals have their own owner: the driver keeps an
      // armed goal moving, a paused goal is a human decision, and a blocked goal
      // already recorded why it waits. A completed goal counts as a done task.
      if (goal.phase === 'complete') state.guard.status = 'done'
      return
    }
    if (state.agent.inbox.nextTurn.length > 0 || state.agent.inbox.nextStep.length > 0) return
    const round = state.guard.rounds + 1
    state.guard.pending = true
    try {
      state.agent.followup(createUserMessage({
        content: renderTurnGuardPrompt(round, turnGuardLimit(state.guard, guard.maxRounds), guard.question),
        source: { kind: 'turn-guard', round },
      }))
      state.guard.rounds = round
    } catch (error: unknown) {
      state.guard.pending = false
      ctx.logger.warn(`goal-round-driver: could not queue turn-guard round ${round} for agent "${state.agent.id}": ${renderThrown(error)}`)
    }
  }

  if (guard.enabled) {
    ctx.systemPrompt.section({
      name: 'turn-guard',
      order: ctx.systemPrompt.getSectionOrder('TOOL_GOAL') + 1,
      text: ({ agent }) => agent !== undefined && ctx.agents.supportsHostTools(agent)
        ? renderTurnGuardGuidance(guard.maxRounds)
        : '',
    })
    ctx.tools.register(defineTool({
      name: 'turn_status',
      description: 'Declare whether the current task is finished. Call this before ending a turn: done when the whole '
        + 'task is complete and verified, blocked only when a user decision or an explicit high-risk approval is '
        + 'genuinely required (include reason), and continue when work remains. The host asks the self-check question '
        + 'again automatically when a turn ends while work is still in progress.',
      parameters: {
        status: {
          type: 'string',
          required: true,
          enum: ['continue', 'done', 'blocked'],
          description: 'Declared state of the current task.',
        },
        reason: {
          type: 'string',
          description: 'Concrete reason; required when status is blocked.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `turn_status: ${value.status}` }],
      },
      execute(args, exec) {
        const agent = exec.agent
        if (agent === undefined || ctx.agents.get(agent.id) !== agent || agent.status !== 'running') {
          throw new HarnessError(
            'turn_status requires the live calling agent inside its active turn',
            'TURN_GUARD_AGENT_REQUIRED',
          )
        }
        if (!ctx.agents.supportsHostTools(agent)) {
          throw new HarnessError(
            'turn_status requires an agent that supports Host tools',
            'TURN_GUARD_AGENT_REQUIRED',
          )
        }
        const status = args.status
        if (status === 'blocked' && (args.reason === undefined || args.reason.trim().length === 0)) {
          throw new HarnessError('reason is required when status is blocked', 'TURN_GUARD_REASON_REQUIRED')
        }
        const state = stateFor(agent)
        state.guard.status = status
        // A self-check turn exists only to obtain this declaration. Ending it at
        // the declaration stops the model from spending one more step — and so
        // from emitting a second, duplicated reply on top of what it already
        // wrote beside the `turn_status` call. `continue` and `blocked` still
        // need that step: the model must justify a block.
        if (status === 'done' && state.guard.selfCheckTurn) exec.concludeTurn()
        return Promise.resolve({ status })
      },
    }))
  }

  /** Remove automatic authority while preserving the durable phase. */
  function disarm(state: DriverState): void {
    try {
      const goal = currentGoal(state)
      if (goal?.activation === 'armed') ctx.goals.disarm(state.agent)
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not disarm agent "${state.agent.id}": ${renderThrown(error)}`)
    }
  }

  /** Preserve claimed step context when this driver drops only its own round. */
  function restoreOtherClaimed(agent: Agent, messages: UserMessage[], messageId: MessageId): void {
    const retained = messages.filter(message => message.id !== messageId
      && !(message.source.kind === 'goal' && message.source.round === 0))
    for (const message of retained.toReversed()) {
      if (agent.inbox.nextStep.some(candidate => candidate.id === message.id)
        || agent.inbox.nextTurn.some(candidate => candidate.id === message.id)) continue
      agent.inbox.prepend('next-step', message)
    }
  }

  /** Process admitted work at quiescence, then reserve at most one next round. */
  async function drive(state: DriverState): Promise<void> {
    const { agent } = state
    if (!readyToDrive(state)) return

    if (state.needsCheckpoint) {
      state.needsCheckpoint = false
      try {
        await ctx.sessions.flush(agent.session)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: durability checkpoint failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarm(state)
        return
      }
      // A mutation or ordinary prompt may have arrived while the checkpoint
      // was settling. Give it its own checkpoint / turn before reserving.
      if (!readyAfterCheckpoint(state)) return
    }

    const attempt = state.attempt
    if (attempt !== undefined) {
      state.attempt = undefined
      state.needsCheckpoint = true
      state.requested = true
      return
    }

    const goal = currentGoal(state)
    if (!drivable(goal)) return
    if (goal.night !== undefined) {
      const night = goal.night
      if (night.handoff !== undefined) {
        if (goal.revision === night.handoff.goalRevision) {
          finishInterruptedNightStop(state, goal)
          return
        }
      } else {
        const reason = nightStopReason(goal, night, Date.now())
        if (reason !== undefined) {
          endOpenNight(state, goal, night, reason)
          return
        }
      }
    }
    // A round started while descendants progress would only wait for them.
    // Every goal mutation requests a checkpoint, so passing the recheck
    // proves this goal view is still current.
    const subagents = ctx.get('subagents')
    if (subagents !== undefined) {
      await Promise.race([subagents.waitForTreeWork(agent), unloading.promise])
      if (!readyAfterCheckpoint(state)) return
    }
    if (goal.night !== undefined && goal.night.handoff === undefined) {
      const reason = nightStopReason(goal, goal.night, Date.now())
      if (reason !== undefined) {
        endOpenNight(state, goal, goal.night, reason)
        return
      }
    }
    if (goal.roundsStarted >= goal.maxGoalRounds) {
      ctx.goals.block(agent, goalRef(goal), {
        code: 'round-limit',
        message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
      })
      return
    }

    const round = goal.roundsStarted + 1
    const night = goal.night
    const nightContext = night !== undefined && night.handoff === undefined
      ? { wrapUp: Date.now() >= night.policy.deadlineAt - night.policy.wrapUpReserveMs }
      : undefined
    const content = renderGoalRoundPrompt(goal, round, nightContext)
    const message = createUserMessage({
      content,
      source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round },
    })
    const reservation: RoundAttempt = {
      goalId: goal.id,
      revision: goal.revision,
      round,
      messageId: message.id,
      content,
      phase: 'queued',
      cancelled: false,
      stale: false,
    }
    state.attempt = reservation
    try {
      agent.followup(message)
    } catch (error: unknown) {
      state.attempt = undefined
      ctx.logger.warn(`goal-round-driver: could not queue round ${round} for agent "${agent.id}": ${renderThrown(error)}`)
      const latest = currentGoal(state)
      if (latest !== undefined && latest.id === goal.id && latest.revision === goal.revision
        && latest.phase === 'active' && latest.activation === 'armed') {
        ctx.goals.block(agent, goalRef(latest), {
          code: 'queue-failed',
          message: `Could not queue goal round ${round}: ${renderThrown(error)}`,
        })
      }
    }
  }

  /** Coalesce triggers onto one agent-local serialized driver. */
  function requestDrive(state: DriverState): void {
    /* v8 ignore next -- teardown may race a final trigger after synchronously closing the step fence */
    if (state.stopping) return
    state.requested = true
    if (state.run !== undefined) return
    let run: Promise<void>
    try {
      run = ctx.agents.withoutInitiator(async () => {
        while (state.requested && !state.stopping) {
          state.requested = false
          try {
            await drive(state)
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: driver failed for agent "${state.agent.id}": ${renderThrown(error)}`)
            disarm(state)
          }
        }
      })
    } catch (error: unknown) {
      ctx.logger.warn(`goal-round-driver: could not start driver for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
      return
    }
    state.run = run
    const retire = (): void => {
      state.run = undefined
      if (state.requested && !state.stopping) requestDrive(state)
    }
    void run.then(retire, (error: unknown) => {
      ctx.logger.warn(`goal-round-driver: driver task rejected for agent "${state.agent.id}": ${renderThrown(error)}`)
      disarm(state)
      retire()
    })
  }

  // One composite effect keeps the step fence installed until this
  // plugin's own scheduling tasks settle.
  ctx.effect(function* () {
    ctx.on('agent/error', ({ agent }) => {
      const state = stateFor(agent)
      disarm(state)
      clearNightTimers(state)
    })

    ctx.on('agent/disposed', ({ agent }) => {
      const state = states.get(agent)
      if (state !== undefined) clearNightTimers(state)
      states.delete(agent)
    })
    ctx.on('agent/created', ({ agent }) => {
      const state = stateFor(agent)
      state.attempt = undefined
      state.competingQueued = false
      state.needsCheckpoint = false
      state.truncated = 0
      state.approvalAsks.clear()
      scheduleNightReconcile(state)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      const state = stateFor(agent)
      if (status === 'idle') {
        state.competingQueued = false
        const attempt = state.attempt
        const goal = currentGoal(state)
        // Fence the pause to the exact dropped attempt's ref. A resume bumps
        // the revision, so a host pause followed by an immediate resume (before
        // the aborted turn converges to idle) must not re-pause the resumed goal.
        const pause = attempt !== undefined
          && (attempt.phase === 'queued' || attempt.phase === 'claimed' || attempt.cancelled)
          && goal !== undefined && goal.phase === 'active' && goal.activation === 'armed'
          && attempt.goalId === goal.id && attempt.revision === goal.revision
        // A reservation still queued when the agent reaches idle cannot run:
        // withdraw it so human input queued behind it is not stranded.
        if (pause || attempt?.phase === 'queued') {
          state.attempt = undefined
          try {
            if (attempt.phase === 'queued') agent.inbox.remove(attempt.messageId)
            if (pause) ctx.goals.pause(agent, goalRef(goal))
          } catch (error: unknown) {
            ctx.logger.warn(`goal-round-driver: could not settle cancelled goal round for agent "${agent.id}": ${renderThrown(error)}`)
            disarm(state)
          }
        }
        reconcileNight(state)
        syncNightTimers(state)
        requestDrive(state)
        maybeGuard(state)
      }
    })
    ctx.on('goal/changed', ({ agent, change }) => {
      const state = stateFor(agent)
      state.needsCheckpoint = true
      // A host-initiated pause stops goal execution: abort the live turn so the
      // model cannot keep acting or resume in the same turn. A model-initiated
      // pause (update_goal inside its own turn) finishes normally.
      if (change.operation === 'pause' && agent.status === 'running'
        && ctx.agents.currentInitiator() !== agent) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
      syncNightTimers(state)
      requestDrive(state)
    })

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (!agent.inbox.nextTurn.some(candidate => candidate.id === message.id)) return
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.content, message.source, attempt)) return
      state.competingQueued = true
      if (attempt?.phase === 'queued') attempt.stale = true
    })
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.content, message.source, attempt)) {
        attempt.phase = 'claimed'
      }
      if (message.source.kind === 'user') {
        state.guardSuppressed = false
        resetTurnGuard(state.guard)
        // A claimed human message opens a turn, so the work marker survives any
        // turn/start ordering race with this reset.
        state.guard.dirty = true
      }
      else if (message.source.kind === 'turn-guard') {
        state.guard.pending = false
        state.guard.dirty = true
        // The claimed prompt opens a self-check turn: only that shape of turn may
        // end itself on `turn_status(done)`.
        state.guard.selfCheckTurn = true
      }
    })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      const state = stateFor(agent)
      const attempt = state.attempt
      if (attempt !== undefined && sameQueued(message.content, message.source, attempt)) {
        attempt.cancelled = true
      }
    })

    // Night mode skips instead of stalling on human input: approval-required
    // actions are rejected and user questions receive skipped answers. The
    // audit/approval events and durable skip records keep both visible.
    ctx.on('approval/request', (request, next) => {
      const state = states.get(request.agent)
      if (state === undefined || state.stopping) return next()
      let goal: GoalView | undefined
      try {
        goal = currentGoal(state)
      } catch {
        return next()
      }
      if (openNight(goal) === undefined) return next()
      return Promise.resolve('rejected')
    }, { prepend: true })
    ctx.on('user-questions/request', async (request, next) => {
      const agent = request.agent
      if (agent === undefined) return next()
      const state = states.get(agent)
      if (state === undefined || state.stopping) return next()
      let goal: GoalView | undefined
      try {
        goal = currentGoal(state)
      } catch {
        return next()
      }
      if (goal === undefined) return next()
      const open = openNight(goal)
      if (open === undefined || open.handoff !== undefined) return next()
      const subject = questionSubject(request.questions)
      try {
        ctx.goals.recordNightSkip(agent, goalRef(goal), {
          nightId: open.nightId,
          kind: 'decision',
          subject,
          reason: 'Night mode skips user decisions automatically.',
        })
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: could not record skipped question for agent "${agent.id}": ${renderThrown(error)}`)
        return next()
      }
      return { answers: request.questions.map(question => ({ id: question.id, selected: [] })) }
    }, { prepend: true })

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.session !== session) return
      const state = stateFor(agent)
      switch (event.type) {
        case 'user/message':
          if (state.attempt !== undefined && event.data.id === state.attempt.messageId) {
            state.attempt.phase = 'admitted'
          }
          return
        case 'goal/night':
          syncNightTimers(state)
          requestDrive(state)
          return
        case 'approval/asked':
          state.approvalAsks.set(event.data.id, {
            toolName: event.data.toolName,
            ...event.data.reason === undefined ? {} : { reason: event.data.reason },
          })
          return
        case 'approval/decided': {
          const asked = state.approvalAsks.get(event.data.id)
          state.approvalAsks.delete(event.data.id)
          if (asked === undefined
            || (event.data.outcome !== 'rejected' && event.data.outcome !== 'unavailable')) return
          const outcome = event.data.outcome
          queueMicrotask(() => {
            if (state.stopping) return
            let goal: GoalView | undefined
            try {
              goal = currentGoal(state)
            } catch {
              return
            }
            if (goal === undefined) return
            const open = openNight(goal)
            if (open === undefined || open.handoff !== undefined) return
            try {
              ctx.goals.recordNightSkip(state.agent, goalRef(goal), {
                nightId: open.nightId,
                kind: 'high-risk',
                subject: asked.toolName,
                reason: `Approval outcome "${outcome}"${asked.reason === undefined ? '' : `: ${asked.reason}`}`,
              })
            } catch (error: unknown) {
              ctx.logger.warn(`goal-round-driver: could not record skipped approval for agent "${state.agent.id}": ${renderThrown(error)}`)
            }
          })
          return
        }
        case 'assistant/message': {
          const goal = currentGoal(state)
          if (goal?.night !== undefined && goal.night.handoff === undefined
            && goal.night.policy.maxTokens !== undefined) {
            queueMicrotask(() => { settleNight(state) })
          }
          return
        }
        case 'turn/start':
          // A started turn proves real work for the current human request.
          if (!delegated(agent)) state.guard.dirty = true
          return
        case 'turn/end':
          // Every exit path below closes the turn, so the self-check shape is
          // dropped here rather than beside one settlement reason.
          state.guard.selfCheckTurn = false
          if (event.data.reason.kind === 'max-tokens') {
            // A truncated output is an automatic interruption, not a human stop:
            // keep the goal armed so the next idle drives another round. Only a
            // run of consecutive truncations gives up, so a model cannot burn the
            // whole goal allowance on failed attempts forever.
            state.truncated += 1
            const truncatedGoal = currentGoal(state)
            if (truncatedGoal !== undefined && state.truncated >= MAX_CONSECUTIVE_TRUNCATIONS) {
              const attempts = state.truncated
              // Session events must not append to their own log during publication,
              // so the blocker settles on a later turn of the event loop.
              queueMicrotask(() => {
                const latest = currentGoal(state)
                if (latest === undefined || latest.phase !== 'active') return
                try {
                  ctx.goals.block(state.agent, goalRef(latest), {
                    code: 'max-tokens',
                    message: `Model output was truncated ${attempts} consecutive times.`,
                  })
                } catch (error: unknown) {
                  ctx.logger.warn(`goal-round-driver: could not block goal after truncation for agent "${state.agent.id}": ${renderThrown(error)}`)
                }
                disarm(state)
              })
            }
            return
          }
          state.truncated = 0
          if (event.data.reason.kind === 'error') {
            const { code } = event.data.reason.error
            if (code === 'UNSUPPORTED_REASONING_EFFORT' || code === 'UNKNOWN_MODEL') {
              // No prompt can repair a model or effort selection: stay silent
              // until a human message claims a new request.
              state.guardSuppressed = true
            } else if (isDeterministicFailure(code)) {
              // Deterministic failure: one automatic round instead of the whole
              // allowance, so the model gets its single chance to correct what it
              // can and the session stops reporting the same error repeatedly.
              capDeterministicRetries(state.guard)
            }
          }
          if (event.data.reason.kind !== 'aborted') return
          const abortReason = event.data.reason.reason
          // A human cancellation must not be answered by an automatic self-check.
          if (abortReason.kind === 'user') state.guard.status = 'blocked'
          // Agent disposal aborts the round without a pause decision, so continuation
          // is only disarmed and the durable phase stays active, as on driver unload.
          // The next Host continues the interrupted request through its restart
          // recovery, so a self-check queued here would reach it as a second
          // continuation of the same interruption.
          if (abortReason.kind === 'disposed') {
            disarm(state)
            state.guard.dirty = false
            return
          }
          if (state.attempt?.phase === 'claimed' || state.attempt?.phase === 'admitted') {
            state.attempt.cancelled = true
          }
          else disarm(state)
          return
        default:
          return
      }
    })

    /** Fail closed unless the queued prompt still owns the exact live revision. */
    function validReservation(
      state: DriverState,
      content: readonly ContentBlock[],
      source: GoalMessageSource,
    ): boolean {
      const attempt = state.attempt
      const goal = currentGoal(state)
      return ctx.fiber.state === FiberState.ACTIVE
        && !state.stopping && attempt !== undefined && attempt.phase === 'claimed'
      && !attempt.stale && sameQueued(content, source, attempt)
      && goal !== undefined && goal.id === source.goalId && goal.revision === source.revision
      && goal.phase === 'active' && goal.activation === 'armed'
      && source.round === goal.roundsStarted + 1
    }

    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
      const submitted = messages.find((message): message is UserMessage & { source: GoalMessageSource } =>
        isGoalRoundSource(message.source))
      if (submitted === undefined) return next()
      const { content, source } = submitted
      const state = stateFor(agent)
      let valid = false
      try {
        valid = validReservation(state, content, source)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: pre-step check failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarm(state)
      }
      if (!valid) {
        const attempt = state.attempt
        if (attempt !== undefined && sameRound(source, attempt)) {
          attempt.stale = true
          state.attempt = undefined
        }
        restoreOtherClaimed(agent, messages, submitted.id)
        requestDrive(state)
        return { kind: 'reject' }
      }
      let decision: PreStepDecision
      try {
        decision = await next()
      } catch (error: unknown) {
        if (signal.aborted) throw error
        // A throwing downstream hook drops the whole step proposal. Clear the
        // reservation before the balanced no-step turn returns to idle so the
        // next drive pass can reschedule the round.
        state.attempt = undefined
        requestDrive(state)
        throw error
      }
      if (signal.aborted) {
        if (decision.kind === 'enter') restoreOtherClaimed(agent, decision.messages, submitted.id)
        return decision
      }
      if (decision.kind === 'reject') {
        state.attempt = undefined
        const goal = currentGoal(state)
        if (goal !== undefined && goal.id === source.goalId && goal.revision === source.revision
          && goal.phase === 'active' && goal.activation === 'armed') {
          ctx.goals.block(agent, goalRef(goal), {
            code: 'prompt-rejected',
            message: 'Goal round was rejected before entering its step.',
          })
        }
        return decision
      }
      try {
        valid = validReservation(state, content, source)
      } catch (error: unknown) {
        ctx.logger.warn(`goal-round-driver: post-decision check failed for agent "${agent.id}": ${renderThrown(error)}`)
        disarm(state)
        valid = false
      }
      if (!valid) {
        state.attempt = undefined
        restoreOtherClaimed(agent, decision.messages, submitted.id)
        requestDrive(state)
        return { kind: 'reject' }
      }
      return { ...decision, startsRequestSeries: true }
    })

    // Loading a lifecycle driver over existing agents never inherits hidden
    // automatic authority from an earlier producer instance.
    for (const agent of ctx.agents.list()) {
      const state = stateFor(agent)
      disarm(state)
      scheduleNightReconcile(state)
    }

    // Yielded after listener registration, so this close runs first and the
    // composite effect removes listeners only after its promise settles.
    yield async () => {
      unloading.resolve()
      const waits: Promise<void>[] = []
      for (const state of states.values()) {
        state.stopping = true
        clearNightTimers(state)
        disarm(state)
        const attempt = state.attempt
        if (attempt !== undefined) {
          attempt.stale = true
          /* v8 ignore next -- followup reserves the live agent before publishing a queued attempt */
          if (state.agent.status === 'running') {
            state.agent.cancel({ kind: 'parent' })
            waits.push(state.agent.whenIdle())
          }
        }
        if (state.run !== undefined) waits.push(state.run)
      }
      await Promise.allSettled(waits)
      states.clear()
    }
  }, 'goal-round-driver lifecycle')
}
