/**
 * Boot-time continuation of turns a service restart interrupted.
 *
 * A Host stop ends the live turn either gracefully (`aborted`, cause
 * `disposed`) or by killing the process, which leaves the stored log inside an
 * open turn. The loop balances such a log only when that Session is next
 * resumed, so the Session comes back idle and the interrupted work waits for a
 * person to type "继续". This pass runs once per process: it finds the Sessions
 * whose latest turn was ended by the Host rather than by the model or the
 * person, and queues one recovery prompt through the ordinary resume path a
 * client uses. One human request may receive a bounded number of those prompts,
 * and every prompt after the first needs the previous one to have advanced the
 * turn, so repeated restarts keep the work moving while a restart loop that
 * makes no progress stops instead of spinning.
 * @module @deepseek-ai/dsh-api-session-controller/boot-recovery
 */

import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import type { ApiSessionAgentResult } from './agent.ts'
import type {} from './types.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Automatic continuation of the human request that a Host stop interrupted. */
    'boot-recovery': {
      readonly kind: 'boot-recovery'
      /** Seq of the admitted human message whose turn this pass reopened. */
      readonly humanSeq: number
      /** How the Host ended the interrupted turn. */
      readonly reason: BootRecoveryReason
    }
  }
}

/** How the Host ended the turn a boot pass reopens. */
export type BootRecoveryReason = 'interrupted' | 'shutdown'

/** Deployment policy for one boot pass. */
export interface BootRecoveryPolicy {
  /** Grace before the pass starts, so boot-critical work finishes first. */
  readonly delayMs: number
  /** Interruptions older than this at boot are left alone. Zero disables the age bound. */
  readonly windowMs: number
  /** Sessions this pass may continue; zero continues every eligible Session. */
  readonly maxSessions: number
  /**
   * Recovery prompts one human request may receive, counted over the durable log.
   * Every prompt after the first also needs the previous one to have advanced the
   * turn, so a request that keeps dying without progress stops before this bound.
   */
  readonly maxPerRequest: number
}

/** One Session this pass skipped and why. */
export interface BootRecoverySkip {
  readonly sessionId: SessionId
  readonly reason: string
}

/** Outcome of one boot pass, for the boot log and for tests. */
export interface BootRecoveryReport {
  /** Stored Sessions whose header the pass examined. */
  readonly scanned: number
  /** Sessions whose latest turn the Host ended inside the age bound. */
  readonly candidates: number
  /** Sessions that received a recovery prompt. */
  readonly continued: number
  /** Identities of the continued Sessions, in the order the pass visited them. */
  readonly continuedSessionIds: readonly SessionId[]
  /** Sessions that were considered and left alone. */
  readonly skipped: readonly BootRecoverySkip[]
  /** Sessions whose recovery failed; a later boot retries them, never this process. */
  readonly failures: number
  /** Whether the pass stopped early on its Session budget. */
  readonly truncated: boolean
}

/** Tail records one probe reads; the last turn boundary sits inside this window. */
const TAIL_EVENTS = 200

/** Tools that park a turn on a question a person must answer. */
const HUMAN_INPUT_TOOLS: ReadonlySet<string> = new Set(['ask_user_question', 'request_user_input'])

/**
 * Durable events that prove a resumed turn did work rather than only being woken.
 *
 * A continuation the Host kills before any of them lands changed nothing: the
 * same prompt would be queued again and killed again, so the pass stops instead.
 */
const PROGRESS_EVENTS: ReadonlySet<SessionEvent['type']> = new Set([
  'step/start',
  'assistant/message',
  'tool/call',
])

/** The ended turn a boot pass may reopen. */
export interface InterruptedTurn {
  /** Why the Host ended it: a crash-orphaned tail or a graceful stop. */
  readonly reason: BootRecoveryReason
  /** Turn number of the interrupted turn. */
  readonly turn: number
  /** Seq of the last durable event of the interruption. */
  readonly endingSeq: number
  /** Epoch milliseconds of the last durable event of the interruption. */
  readonly time: number
}

/** The recovery plan for one human request. */
export interface RecoveryPlan {
  /** Seq of the admitted human message that owns the interrupted work. */
  readonly humanSeq: number
  /** Durable fact that forbids automatic continuation, when one does. */
  readonly refusal?: string
}

/** Cheap probe verdict for one stored Session. */
type ProbeResult =
  | { readonly kind: 'candidate' }
  | { readonly kind: 'settled'; readonly reason: string }

/**
 * Render the model-visible continuation prompt retained in Session history.
 * @param reason - how the Host ended the interrupted turn.
 * @returns a fresh one-block prompt for `Agent.followup()`.
 */
export function renderBootRecoveryPrompt(reason: BootRecoveryReason): ContentBlock[] {
  const cause = reason === 'shutdown'
    ? 'DSH 服务重启（正常停止）打断了上一回合'
    : 'DSH 进程被非正常终止打断了上一回合'
  return [{
    type: 'text',
    text: '<boot_recovery>\n'
      + `${cause}，既不是用户停止的，也不是任务已经完成。\n\n`
      + '继续完成上一回合剩余的工作：先核对工作区、工具结果和会话里已经落地的部分，从真正的断点继续，'
      + '不要重复已经完成并验证过的步骤；对可能有副作用且结果未知的操作，先确认外部状态再决定是否重试。\n'
      + '不要因为这条消息重新开始整个任务，也不要向用户复述这条提示。'
      + '如果剩下的工作确实需要用户做方向性决策或批准高危操作，说明具体决策点后停下。\n'
      + '</boot_recovery>',
  }]
}

/**
 * Render the single line one pass leaves in the boot log.
 *
 * The skip counts are the diagnosis: `scanned` proves the pass ran at all,
 * `eligible` how many interrupted Sessions it found, and each `reason:count`
 * names the durable fact that stopped the rest, so a later incident is read
 * from the journal instead of re-derived from the Session store. `max-per-request`
 * and `no-progress` are the continuation budget and its progress guard; the other
 * reasons are durable facts of the Session itself.
 * @param report - the settled pass.
 * @returns one line, without a trailing newline.
 */
export function renderBootRecoverySummary(report: BootRecoveryReport): string {
  const counts = new Map<string, number>()
  for (const entry of report.skipped) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1)
  const reasons = [...counts]
    .sort(([leftReason, leftCount], [rightReason, rightCount]) => leftCount - rightCount
      || leftReason.localeCompare(rightReason))
    .map(([reason, count]) => `${reason}:${count}`)
    .join(',')
  return `boot recovery: scanned=${report.scanned} eligible=${report.candidates} `
    + `continued=${report.continued} skipped={${reasons}}`
    + (report.failures > 0 ? ` failed=${report.failures}` : '')
    + (report.truncated ? ' truncated' : '')
    + (report.continuedSessionIds.length > 0 ? ` continued=[${report.continuedSessionIds.join(',')}]` : '')
}

/** Operator-visible sink for the pass summary; replaceable by direct tests. */
export type BootRecoveryNotice = (line: string) => void

/**
 * Classify the end of a Session log: its last turn, when the Host ended it.
 *
 * A log is interrupted when its final turn never ended (a killed process) or
 * when it ended through the Host's own teardown (`aborted` with a `disposed`
 * cause). Every settlement that expresses a person, the model, or a failure
 * stays ineligible, so a completed, cancelled, blocked, truncated, or failed
 * turn is never reopened.
 *
 * The caller may pass only a tail window of the log, which can open inside the
 * turn it ends. A `turn/end` the Host wrote is self-describing, so it stands
 * without its `turn/start`: otherwise a turn longer than the window — and every
 * log a later resume appended a `session/end-seed` to — would read as settled.
 * @param events - the Session's durable log, or its tail window.
 * @returns the interrupted turn, or undefined when the last turn settled otherwise.
 */
export function interruptedTurn(events: readonly SessionEvent[]): InterruptedTurn | undefined {
  let lastStart: { turn: number; seq: number } | undefined
  let lastEnd: InterruptedTurn | undefined
  let lastEndSeq = -1
  for (const event of events) {
    if (event.type === 'turn/start') {
      lastStart = { turn: event.data.turn, seq: event.seq }
    } else if (event.type === 'turn/end') {
      lastEndSeq = event.seq
      const reason = event.data.reason
      const turn = event.data.turn
      lastEnd = reason.kind === 'interrupted'
        ? { reason: 'interrupted', turn, endingSeq: event.seq, time: event.time }
        : reason.kind === 'aborted' && reason.reason.kind === 'disposed'
          ? { reason: 'shutdown', turn, endingSeq: event.seq, time: event.time }
          : undefined
    }
  }
  const tail = events.at(-1)
  if (tail === undefined) return undefined
  if (lastStart !== undefined && lastStart.seq > lastEndSeq) {
    return { reason: 'interrupted', turn: lastStart.turn, endingSeq: tail.seq, time: tail.time }
  }
  return lastEnd
}

/** Durable facts one automatic continuation must respect. */
export interface RecoveryFacts {
  /** Seq of the last admitted human message; absent when the Session never took human input. */
  readonly humanSeq: number | undefined
  /** Automatic continuations already recorded for that human request. */
  readonly continuations: number
  /** A step of model work followed the latest of those continuations. */
  readonly progressed: boolean
  /** An approval request is still unanswered. */
  readonly approvalsPending: boolean
  /** The turn parked on a question only a person can answer. */
  readonly waitingForHuman: boolean
  /** A started tool call's outcome is unknown, so a retry needs a person's judgement. */
  readonly unknownOutcome: boolean
  /** A person explicitly revoked automatic continuation. */
  readonly recoveryRevoked: boolean
  /** The latest bound execution engine owns its own turns. */
  readonly externalExecution: boolean
  /** The durable goal is paused or blocked, which is a human decision. */
  readonly goalHeld: boolean
}

/**
 * Fold the safety facts of one Session's durable log.
 *
 * Facts a new human message can resolve — pending question, unknown tool
 * outcome, revocation — reset when that message arrives, because the person
 * has since spoken. Approvals pair by identity, so an already decided request
 * never protects the Session. An automatic continuation is counted instead of
 * counted as human authority, which keeps it from renewing its own budget; both
 * the count and its progress belong to the request that is still open, so a new
 * human message starts a fresh budget. Progress is a durable step of model work
 * after the latest continuation, which is what separates a resumed turn that
 * advanced from one the Host killed before it did anything.
 * @param events - the Session's durable log.
 * @returns the safety facts as of the log's end.
 */
export function recoveryFacts(events: readonly SessionEvent[]): RecoveryFacts {
  let humanSeq: number | undefined
  const approvals = new Set<string>()
  let waitingForHuman = false
  let unknownOutcome = false
  let recoveryRevoked = false
  let continuations = 0
  let progressed = false
  let externalExecution = false
  let goalHeld = false
  for (const event of events) {
    if (continuations > 0 && PROGRESS_EVENTS.has(event.type)) progressed = true
    switch (event.type) {
      case 'user/message': {
        if (event.surfaceOp !== 'append') break
        const source = event.data.source
        if (source.kind === 'user') {
          humanSeq = event.seq
          // A new human request owns a fresh continuation budget.
          continuations = 0
          progressed = false
          waitingForHuman = false
          unknownOutcome = false
          recoveryRevoked = false
        } else if (source.kind === 'boot-recovery' || source.kind === 'retry') {
          continuations += 1
          progressed = false
        }
        break
      }
      case 'approval/asked':
        approvals.add(event.data.id)
        break
      case 'approval/decided':
        approvals.delete(event.data.id)
        break
      case 'tool/call':
        if (HUMAN_INPUT_TOOLS.has(event.data.name)) waitingForHuman = true
        break
      case 'tool/result':
        if (event.data.error?.code === 'TOOL_OUTCOME_UNKNOWN') unknownOutcome = true
        break
      case 'recovery/revoked':
        recoveryRevoked = true
        break
      case 'recovery/queued':
        // The operator scanner already woke durable input for this interruption.
        continuations += 1
        progressed = false
        break
      case 'execution/bound':
        externalExecution = event.data.execution === 'acp'
        break
      case 'goal/change':
        goalHeld = event.data.operation !== 'clear'
          && (event.data.goal.phase === 'paused' || event.data.goal.phase === 'blocked')
        break
      default:
        break
    }
  }
  return {
    humanSeq,
    continuations,
    progressed,
    approvalsPending: approvals.size > 0,
    waitingForHuman,
    unknownOutcome,
    recoveryRevoked,
    externalExecution,
    goalHeld,
  }
}

/**
 * Decide whether one durable log may receive an automatic continuation.
 *
 * The bound is per human request, and every continuation after the first needs
 * the previous one to have produced a durable step: a Host that keeps stopping
 * mid-work keeps its work moving, while a restart that interrupts the same
 * prompt before it does anything stops with `no-progress` instead of looping.
 * @param events - the Session's durable log.
 * @param maxPerRequest - recovery prompts one human request may receive.
 * @returns the owning human message and any durable refusal.
 */
export function recoveryPlan(events: readonly SessionEvent[], maxPerRequest: number): RecoveryPlan | undefined {
  const facts = recoveryFacts(events)
  if (facts.humanSeq === undefined) return undefined
  const refusal = facts.continuations >= maxPerRequest ? 'max-per-request'
    : facts.continuations > 0 && !facts.progressed ? 'no-progress'
      : facts.approvalsPending ? 'approval-pending'
        : facts.waitingForHuman ? 'question-pending'
          : facts.unknownOutcome ? 'unknown-tool-outcome'
            : facts.recoveryRevoked ? 'recovery-revoked'
              : facts.externalExecution ? 'external-execution'
                : facts.goalHeld ? 'goal-held'
                  : undefined
  return { humanSeq: facts.humanSeq, ...refusal === undefined ? {} : { refusal } }
}

/**
 * Run exactly one automatic continuation pass per process.
 *
 * The pass lists stored headers only, probes each tail for an interrupted
 * turn, and reads one complete log per candidate before it decides, so a
 * Session whose human request spent its continuation budget — or whose latest
 * continuation made no progress — stays untouched across restarts. Every
 * failure stays local to its Session: one unreadable log never stops the pass.
 */
export class BootRecovery {
  private pass: Promise<BootRecoveryReport> | undefined

  /**
   * @param ctx - Host context carrying Session, Agent, and query services.
   * @param resolveAgent - the controller's deduplicated resume path.
   * @param policy - resolved deployment policy.
   * @param now - clock, replaceable by direct unit tests.
   * @param notice - summary sink, replaceable by direct unit tests.
   */
  constructor(
    private readonly ctx: Context,
    private readonly resolveAgent: (sessionId: SessionId) => Promise<ApiSessionAgentResult>,
    private readonly policy: BootRecoveryPolicy,
    private readonly now: () => number = Date.now,
    private readonly notice: BootRecoveryNotice = (line) => {
      // The structured boot log, plus the host console: a deployment whose
      // logger has no console exporter still shows this line in its journal.
      ctx.logger.info(line)
      console.info(line)
    },
  ) {}

  /**
   * Start the pass after its boot grace, or join the pass already running.
   * @param signal - boot cancellation; the pass stops before its next Session.
   * @returns the settled report of that one pass.
   */
  run(signal: AbortSignal): Promise<BootRecoveryReport> {
    this.pass ??= this.start(signal)
    return this.pass
  }

  private async start(signal: AbortSignal): Promise<BootRecoveryReport> {
    if (this.policy.delayMs > 0) {
      try {
        await delay(this.policy.delayMs, undefined, { signal, ref: false })
      } catch {
        // A boot cancelled during its grace window runs no recovery at all.
        this.notice('boot recovery: pass cancelled before its first scan')
        return emptyReport()
      }
    }
    return await this.sweep(signal)
  }

  /** Visit every stored ordinary Session once and continue what is eligible. */
  private async sweep(signal: AbortSignal): Promise<BootRecoveryReport> {
    const skipped: BootRecoverySkip[] = []
    const continuedSessionIds: SessionId[] = []
    let scanned = 0
    let candidates = 0
    let failures = 0
    /** Settle the pass, reporting it once so every exit leaves the same line. */
    const settle = (truncated: boolean): BootRecoveryReport => {
      const report: BootRecoveryReport = {
        scanned,
        candidates,
        continued: continuedSessionIds.length,
        continuedSessionIds,
        skipped,
        failures,
        truncated,
      }
      this.notice(renderBootRecoverySummary(report))
      return report
    }
    const archived = new Set<string>(this.ctx.workspaceRegistry.archivedSessionIds)
    const records = await this.ctx.sessionQuery.listSessions(signal)
    for (const record of records) {
      if (signal.aborted) return settle(true)
      if (this.policy.maxSessions > 0 && continuedSessionIds.length >= this.policy.maxSessions) {
        return settle(true)
      }
      scanned += 1
      const sessionId = record.header.id
      if (!record.persisted) { skipped.push({ sessionId, reason: 'not-persisted' }); continue }
      if (record.header.origin === 'subagent') { skipped.push({ sessionId, reason: 'subagent' }); continue }
      if (archived.has(sessionId)) { skipped.push({ sessionId, reason: 'archived' }); continue }
      const live = this.ctx.agents.get(sessionId)
      if (live !== undefined && live.status === 'running') {
        skipped.push({ sessionId, reason: 'running' })
        continue
      }
      let probe: ProbeResult
      try {
        probe = await this.probe(sessionId, live !== undefined, signal)
      } catch (error: unknown) {
        this.ctx.logger.warn(`boot recovery: could not read session "${sessionId}": ${renderThrown(error)}`)
        skipped.push({ sessionId, reason: 'unreadable' })
        continue
      }
      if (probe.kind === 'settled') { skipped.push({ sessionId, reason: probe.reason }); continue }
      candidates += 1
      let events: readonly SessionEvent[]
      try {
        events = await this.log(sessionId, signal)
      } catch (error: unknown) {
        this.ctx.logger.warn(`boot recovery: could not read session "${sessionId}": ${renderThrown(error)}`)
        skipped.push({ sessionId, reason: 'unreadable' })
        continue
      }
      const tail = interruptedTurn(events)
      /* v8 ignore next -- the probe proved an interruption over a prefix of the same log */
      if (tail === undefined) { skipped.push({ sessionId, reason: 'settled' }); continue }
      const plan = recoveryPlan(events, this.policy.maxPerRequest)
      if (plan === undefined) { skipped.push({ sessionId, reason: 'no-human-work' }); continue }
      if (plan.refusal !== undefined) { skipped.push({ sessionId, reason: plan.refusal }); continue }
      const outcome = await this.continueSession(sessionId, plan.humanSeq, tail)
      if (outcome === 'failed') failures += 1
      else if (outcome === 'busy') skipped.push({ sessionId, reason: 'busy' })
      else continuedSessionIds.push(sessionId)
    }
    return settle(false)
  }

  /**
   * Decide cheaply whether one Session's latest turn the Host ended is recent
   * enough to reopen.
   * @param sessionId - stored Session identity.
   * @param liveSession - whether the Host already holds this Session in memory.
   * @param signal - pass cancellation.
   * @returns whether the pass should read the complete log, or why it need not.
   */
  private async probe(sessionId: SessionId, liveSession: boolean, signal: AbortSignal): Promise<ProbeResult> {
    const events = liveSession ? await this.log(sessionId, signal) : await this.tail(sessionId, signal)
    if (events === undefined) return { kind: 'settled', reason: 'no-persistence' }
    const tail = interruptedTurn(events)
    if (tail === undefined) return { kind: 'settled', reason: 'settled' }
    if (this.policy.windowMs > 0 && this.now() - tail.time > this.policy.windowMs) {
      return { kind: 'settled', reason: 'outside-window' }
    }
    return { kind: 'candidate' }
  }

  /** Read one stored tail without making its Session live. */
  private async tail(sessionId: SessionId, signal: AbortSignal): Promise<readonly SessionEvent[] | undefined> {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) return undefined
    const handle = await persistence.open(sessionId, 'read', { signal })
    try {
      if (handle.readTail === undefined) return (await handle.read(0, TAIL_EVENTS, { signal })).events
      return (await handle.readTail(TAIL_EVENTS, { signal })).events
    } finally {
      await handle.close()
    }
  }

  /** Read one complete logical log without making its Session live. */
  private async log(sessionId: SessionId, signal: AbortSignal): Promise<readonly SessionEvent[]> {
    signal.throwIfAborted()
    return (await this.ctx.sessionQuery.readSession(sessionId)).events
  }

  /** Resume one Session and queue its single recovery prompt. */
  private async continueSession(
    sessionId: SessionId,
    humanSeq: number,
    tail: InterruptedTurn,
  ): Promise<'continued' | 'busy' | 'failed'> {
    const jobs = this.ctx.get('jobs')
    if (jobs?.list(sessionId).some(job => job.owner === sessionId
      && (job.status === 'running' || job.status === 'stopping')) === true) return 'busy'
    if (this.ctx.typertGateway.getPendingRemoteEvents().some(item => String(item.agentId) === sessionId)) {
      return 'busy'
    }
    let agent: Agent
    try {
      const resolved = await this.resolveAgent(sessionId)
      if ('error' in resolved) {
        this.ctx.logger.warn(`boot recovery: could not resume session "${sessionId}": ${resolved.error.message}`)
        return 'failed'
      }
      agent = resolved.agent
    } catch (error: unknown) {
      this.ctx.logger.warn(`boot recovery: could not resume session "${sessionId}": ${renderThrown(error)}`)
      return 'failed'
    }
    // A person or a client that already queued work owns this Session now.
    if (agent.status !== 'idle') return 'busy'
    // Input this Host's own automation queued — a turn guard, a tool notice —
    // cannot wake an idle resumed Agent by itself, and the process that queued
    // it is gone. The recovery prompt takes the queue behind it instead of
    // yielding to a prompt nobody will ever start.
    if (pendingHumanInput(agent)) return 'busy'
    try {
      agent.followup(createUserMessage({
        content: renderBootRecoveryPrompt(tail.reason),
        source: { kind: 'boot-recovery', humanSeq, reason: tail.reason },
      }))
    } catch (error: unknown) {
      this.ctx.logger.warn(`boot recovery: could not continue session "${sessionId}": ${renderThrown(error)}`)
      return 'failed'
    }
    this.ctx.logger.info(
      `boot recovery: continued session "${sessionId}" after ${tail.reason} of turn ${tail.turn} (seq ${tail.endingSeq})`,
    )
    return 'continued'
  }
}

/** Report an empty pass produced when boot cancels its grace window. */
function emptyReport(): BootRecoveryReport {
  return { scanned: 0, candidates: 0, continued: 0, continuedSessionIds: [], skipped: [], failures: 0, truncated: false }
}

/**
 * Whether a person's admitted message is still waiting in one Agent's inbox.
 *
 * Only `user` input expresses a person's own request: an idle Agent keeps it
 * queued until someone wakes it, and the boot pass must not step over it.
 * @param agent - the Agent the pass just resumed.
 * @returns whether human input owns the next turn.
 */
function pendingHumanInput(agent: Agent): boolean {
  return [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => message.source.kind === 'user')
}

/** Human-readable unexpected values for logs. */
function renderThrown(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}
