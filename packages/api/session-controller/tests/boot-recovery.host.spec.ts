/**
 * Boot continuation of turns a Host stop interrupted: durable eligibility, the
 * per-request continuation budget with its no-progress guard, and the real
 * resume path.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId, TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BootRecovery,
  interruptedTurn,
  recoveryPlan,
  renderBootRecoveryPrompt,
  renderBootRecoverySummary,
} from '../src/boot-recovery.ts'
import type { BootRecoveryPolicy, BootRecoveryReport } from '../src/boot-recovery.ts'
import { createSessionTestController } from './test-remote.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const roots: Context[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const ctx of roots.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Base event time of every fixture, so the age window is deterministic. */
const NOW = 1_700_000_000_000

/** Cache-less query engine: the boot pass needs list and exact reads only. */
class BootRecoveryQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

interface Stack {
  readonly ctx: Context
  readonly adapter: MockAdapter
  readonly dir: string
  /** The single pass instance the plugin owns for this Host generation. */
  readonly recovery: BootRecovery
  /** Every summary line the generation's passes reported. */
  readonly notices: string[]
}

/** Mount one Host generation over a persistent Session root. */
async function mount(dir: string, adapter: MockAdapter): Promise<Stack> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: dir })
  await ctx.plugin(AgentLoop, { agents: [] })
  new BootRecoveryQuery(ctx)
  ctx.provide('workspaceRegistry', { archivedSessionIds: [], list: () => [] } as never)
  ctx.provide('typertGateway', { getPendingRemoteEvents: () => [] } as never)
  ctx.llm.registerAdapter(['mock'], adapter)
  const notices: string[] = []
  const recovery = new BootRecovery(ctx, resumer(ctx), POLICY, () => NOW + 1_000, line => notices.push(line))
  return { ctx, adapter, dir, recovery, notices }
}

/**
 * The ordinary resume path a client uses, with the test model.
 * @param ctx - Host generation holding the Agent loop.
 * @returns a resolver the pass can call for one stored Session.
 */
function resumer(ctx: Context): (sessionId: SessionId) => Promise<{ agent: Agent } | { error: never }> {
  return async (sessionId) => {
    try {
      const handle = await ctx.agentLoop.resume(ctx, {
        resumeSessionId: sessionId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      return { agent: handle.agent }
    } catch (error: unknown) {
      return { error: { code: 'gateway/internal', message: String(error), data: {} } as never }
    }
  }
}

/** Create a fresh Session root and its first Host generation. */
async function freshRoot(adapter = new MockAdapter([textResponse('continued')])): Promise<Stack> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-boot-recovery-'))
  dirs.push(dir)
  return await mount(dir, adapter)
}

/** Header for one seeded Session. */
function header(id: string, extra: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>(id),
    createdAt: 1,
    isSeeded: false,
    cwd: '/workspace',
    ...extra,
  }
}

/** Append one complete log under a header, then materialize it. */
async function seed(ctx: Context, meta: SessionHeader, events: readonly SessionEvent[]): Promise<void> {
  const handle = await ctx.sessionPersistence.create(meta)
  if (events.length > 0) await handle.append(events)
  await handle.flush()
  await handle.close()
}

/**
 * The protected system surface head every stored Session starts with; without
 * it a resumed Agent could not append its own rendering.
 */
function systemHead(turn = 1, time = NOW): SessionEvent {
  return {
    type: 'system/message',
    seq: SessionSeq(2),
    time,
    surfaceOp: 'append',
    data: { turn, step: 1, message: createSystemMessage('instructions') },
  }
}

/** A turn that opened and never settled: a killed process. */
function openTurn(human: string, turn = 1, time = NOW): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time, data: { turn } },
    { type: 'step/start', seq: SessionSeq(1), time, data: { turn, step: 1 } },
    systemHead(turn, time),
    {
      type: 'user/message',
      seq: SessionSeq(3),
      time,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: human }], source: { kind: 'user' } }),
    },
    { type: 'step/end', seq: SessionSeq(4), time, data: { turn, step: 1 } },
  ]
}

/** A turn that settled for the given reason. */
function settledTurn(reason: TurnEndReason, human = 'task', time = NOW): SessionEvent[] {
  return [
    ...openTurn(human, 1, time),
    { type: 'turn/end', seq: SessionSeq(5), time, data: { turn: 1, reason } },
  ]
}

/** Offset a fixture's seqs and times so several turns can share one log. */
function offset(events: readonly SessionEvent[], by: number, time = NOW): SessionEvent[] {
  return events.map(event => ({ ...event, seq: SessionSeq(event.seq + by), time }))
}

/** One queued next turn, exactly as a durable inbox splice records it. */
function queuedNextTurn(message: UserMessage): SessionEvent {
  return {
    type: 'agent/inbox/spliced',
    seq: SessionSeq(0),
    time: NOW,
    data: { target: 'next-turn', start: 0, inserted: [message] },
  }
}

/**
 * The self-check prompt the goal driver queued while the Host was stopping.
 *
 * Its source is not a person's, and no client is left to wake it, so an idle
 * resumed Agent would keep it forever.
 */
function queuedTurnGuard(): UserMessage {
  return {
    id: brandString<MessageId>('message-turn-guard'),
    role: 'user',
    content: [{ type: 'text', text: '<turn_guard>\n任务自检（第 1/8 轮）\n</turn_guard>' }],
    source: { kind: 'turn-guard', round: 1 },
  } as unknown as UserMessage
}

/** A person's message a client queued but the Host never started. */
function queuedHuman(text = '继续'): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** The marker a later resume appends after restoring a log. */
function endSeed(): SessionEvent {
  return { type: 'session/end-seed', seq: SessionSeq(0), time: NOW, data: {} }
}

/**
 * A turn longer than one probe window, so a tail read opens inside it.
 * @param reason - how the turn ended.
 * @param human - the admitted human request that owns the turn.
 * @returns the turn as one contiguous log from seq 0.
 */
function longTurn(reason: TurnEndReason, human = 'long task'): SessionEvent[] {
  const head = openTurn(human)
  const padding: SessionEvent[] = []
  for (let step = 2; step <= 130; step++) {
    padding.push({ type: 'step/start', seq: SessionSeq(padding.length), time: NOW, data: { turn: 1, step } })
    padding.push({ type: 'step/end', seq: SessionSeq(padding.length), time: NOW, data: { turn: 1, step } })
  }
  return [
    ...head,
    ...offset(padding, head.length),
    { type: 'turn/end', seq: SessionSeq(head.length + padding.length), time: NOW, data: { turn: 1, reason } },
  ]
}

/** The recovery prompt one pass recorded for a human request, exactly as the log stores it. */
function continuationMessage(humanSeq: number, seq: number, time = NOW): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: createUserMessage({
      content: [{ type: 'text', text: '<boot_recovery>continue</boot_recovery>' }],
      source: { kind: 'boot-recovery', humanSeq, reason: 'shutdown' },
    }),
  }
}

/** One durable step of model work. */
function stepStart(turn: number, step: number, seq: number, time = NOW): SessionEvent<'step/start'> {
  return { type: 'step/start', seq: SessionSeq(seq), time, data: { turn, step } }
}

/** One durable assistant message. */
function assistantMessage(turn: number, step: number, seq: number, time = NOW): SessionEvent<'assistant/message'> {
  return {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'continuing' }],
        source: { kind: 'model', provider: 'mock', model: 'mock' },
      }),
    },
  }
}

/**
 * One turn that carried an automatic continuation, exactly as the production log
 * records it: the turn and its first step open, the recovery message is
 * admitted, and the model either did durable work before the Host ended the turn
 * or did not.
 *
 * Progress is counted after the recovery message — the step that opens the
 * carrying turn precedes it — so a continuation the Host killed before the model
 * produced anything has no progress at all.
 * @param turn - turn number of the carrying turn.
 * @param humanSeq - seq of the human request the continuation reopens.
 * @param progressed - whether the model produced durable work after the message.
 * @param end - how the Host ended the carrying turn.
 * @param time - event time of this turn.
 */
function recoveryTurn(
  turn: number,
  humanSeq: number,
  progressed: boolean,
  end: TurnEndReason = { kind: 'aborted', reason: { kind: 'disposed' } },
  time = NOW,
): SessionEvent[] {
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time, data: { turn } },
    stepStart(turn, 1, 1, time),
    continuationMessage(humanSeq, 2, time),
  ]
  if (progressed) {
    events.push(
      assistantMessage(turn, 1, 3, time),
      { type: 'step/end', seq: SessionSeq(4), time, data: { turn, step: 1 } },
      stepStart(turn, 2, 5, time),
      { type: 'step/end', seq: SessionSeq(6), time, data: { turn, step: 2 } },
    )
  } else {
    events.push({ type: 'step/end', seq: SessionSeq(3), time, data: { turn, step: 1 } })
  }
  events.push({ type: 'turn/end', seq: SessionSeq(events.length), time, data: { turn, reason: end } })
  return events
}

/**
 * Wait until the running Agent loop reaches one test condition.
 * @param predicate - condition the loop satisfies once it has advanced.
 * @param timeoutMs - bound for a stuck generation.
 */
async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the Agent loop')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Compose turn fragments into one contiguous log, re-sequencing each.
 * @param time - event time every fragment records.
 * @param fragments - turns in log order.
 * @returns the log with monotonically increasing seqs.
 */
function logAt(time: number, ...fragments: readonly (readonly SessionEvent[])[]): SessionEvent[] {
  const events: SessionEvent[] = []
  for (const fragment of fragments) events.push(...offset(fragment, events.length, time))
  return events
}

/** The policy every test uses unless it overrides one field; the cap mirrors the deployment default. */
const POLICY: BootRecoveryPolicy = { delayMs: 0, windowMs: 30 * 60_000, maxSessions: 10, maxPerRequest: 3 }

/**
 * Run the Host generation's single pass, exactly as the plugin starts it.
 * @param stack - mounted Host generation.
 * @returns the settled report of that generation's one pass.
 */
async function pass(stack: Stack): Promise<Awaited<ReturnType<BootRecovery['run']>>> {
  return await stack.recovery.run(new AbortController().signal)
}

/**
 * Run one extra pass with its own policy instance.
 * @param stack - mounted Host generation.
 * @param overrides - policy fields this pass overrides.
 * @returns the report of that extra pass.
 */
async function passWith(
  stack: Stack,
  overrides: Partial<BootRecoveryPolicy>,
): Promise<Awaited<ReturnType<BootRecovery['run']>>> {
  const recovery = new BootRecovery(
    stack.ctx,
    resumer(stack.ctx),
    { ...POLICY, ...overrides },
    () => NOW + 1_000,
    line => stack.notices.push(line),
  )
  return await recovery.run(new AbortController().signal)
}

/** Every durable continuation this log records. */
async function continuations(ctx: Context, sessionId: SessionId): Promise<readonly SessionEvent<'user/message'>[]> {
  const events = (await ctx.sessionQuery.readSession(sessionId)).events
  return events.filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message'
    && event.data.source.kind === 'boot-recovery')
}

describe('interruptedTurn', () => {
  it('reads an open tail turn as a crash interruption', () => {
    const turn = interruptedTurn(openTurn('task'))
    expect(turn).toMatchObject({ reason: 'interrupted', turn: 1, endingSeq: 4 })
  })

  it('reads a disposed abort as a Host shutdown', () => {
    const turn = interruptedTurn(settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } }))
    expect(turn).toMatchObject({ reason: 'shutdown', turn: 1, endingSeq: 5 })
  })

  it('reads a Host-ended turn a tail window opens inside', () => {
    const log = longTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    // The window cannot see the turn/start; the Host's own turn/end still proves it.
    expect(log.slice(-200).some(event => event.type === 'turn/start')).toBe(false)
    expect(interruptedTurn(log.slice(-200))).toEqual({
      reason: 'shutdown',
      turn: 1,
      endingSeq: log.length - 1,
      time: NOW,
    })
  })

  it('leaves a long completed turn alone when its window opens inside', () => {
    const log = longTurn({ kind: 'completed' })
    expect(interruptedTurn(log.slice(-200))).toBeUndefined()
  })

  it.each<TurnEndReason>([
    { kind: 'completed' },
    { kind: 'blocked' },
    { kind: 'max-tokens' },
    { kind: 'forked' },
    { kind: 'interrupted' },
    { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'aborted', reason: { kind: 'parent' } },
    { kind: 'aborted', reason: { kind: 'hook', reason: 'stop' } },
    { kind: 'error', error: { code: 'RATE_LIMIT', message: 'slow down' } },
  ])('leaves $kind settlements alone', (reason) => {
    expect(interruptedTurn(settledTurn(reason))?.reason).toBe(reason.kind === 'interrupted' ? 'interrupted' : undefined)
  })

  it('ignores a log with no turn', () => {
    expect(interruptedTurn([])).toBeUndefined()
  })
})

describe('recoveryPlan', () => {
  const human = openTurn('task')

  it('refuses a Session without admitted human work', () => {
    expect(recoveryPlan([], 1)).toBeUndefined()
    expect(recoveryPlan([{ ...human[0]!, seq: SessionSeq(0) }], 1)).toBeUndefined()
  })

  it('refuses a request that already spent its only continuation', () => {
    expect(recoveryPlan([...human, continuationMessage(3, 5)], 1)?.refusal).toBe('max-per-request')
  })

  it('refuses a request that spent its budget, however much it achieved', () => {
    const first = continuationMessage(3, 5)
    const more = stepStart(2, 2, 8)
    expect(recoveryPlan([...human, first, stepStart(2, 2, 6), continuationMessage(3, 7), more], 2)?.refusal)
      .toBe('max-per-request')
    expect(recoveryPlan([...human, first, stepStart(2, 2, 6)], 3)).toEqual({ humanSeq: 3 })
  })

  it('allows another continuation only when the previous one made progress', () => {
    const continued = continuationMessage(3, 5)
    expect(recoveryPlan([...human, continued], 3)?.refusal).toBe('no-progress')
    // A step that opens after the message, an assistant answer, or a tool call
    // each prove the resumed turn did something the next one can build on.
    const call: SessionEvent = {
      type: 'tool/call',
      seq: SessionSeq(6),
      time: NOW,
      data: {
        turn: 2,
        step: 1,
        callId: brandString<ToolCallId>('call-progress'),
        name: 'bash',
        arguments: '{}',
      },
    }
    expect(recoveryPlan([...human, continued, stepStart(2, 1, 6)], 3)).toEqual({ humanSeq: 3 })
    expect(recoveryPlan([...human, continued, assistantMessage(2, 1, 6)], 3)).toEqual({ humanSeq: 3 })
    expect(recoveryPlan([...human, continued, call], 3)).toEqual({ humanSeq: 3 })
  })

  it('starts a fresh budget at the next human message', () => {
    // The production shape: the previous request was continued once, the person
    // then sent a new message, and that new request owes its own budget.
    const nextRequest: SessionEvent = {
      type: 'user/message',
      seq: SessionSeq(9),
      time: NOW,
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } }),
    }
    const log = [...human, continuationMessage(3, 5), stepStart(2, 2, 6), nextRequest]
    expect(recoveryPlan(log, 1)).toEqual({ humanSeq: 9 })
  })

  it('refuses a turn that waits for a person', () => {
    const question: SessionEvent = {
      type: 'tool/call',
      seq: SessionSeq(5),
      time: NOW,
      data: {
        turn: 1,
        step: 1,
        callId: brandString<ToolCallId>('call'),
        name: 'ask_user_question',
        arguments: '{}',
      },
    }
    expect(recoveryPlan([...human, question], 1)?.refusal).toBe('question-pending')
  })

  it('refuses an unanswered approval and allows a decided one', () => {
    const asked: SessionEvent = {
      type: 'approval/asked',
      seq: SessionSeq(5),
      time: NOW,
      data: { id: brandString<ApprovalRequestId>('approval'), toolName: 'bash' },
    }
    const decided: SessionEvent = {
      type: 'approval/decided',
      seq: SessionSeq(6),
      time: NOW,
      data: { id: brandString<ApprovalRequestId>('approval'), outcome: 'allowed-once' },
    }
    expect(recoveryPlan([...human, asked], 1)?.refusal).toBe('approval-pending')
    expect(recoveryPlan([...human, asked, decided], 1)?.refusal).toBeUndefined()
  })

  it('refuses a revoked or externally driven Session', () => {
    const revoked: SessionEvent = { type: 'recovery/revoked', seq: SessionSeq(5), time: NOW, data: { reason: 'user' } }
    const bound: SessionEvent = { type: 'execution/bound', seq: SessionSeq(5), time: NOW, data: { execution: 'acp' } }
    expect(recoveryPlan([...human, revoked], 1)?.refusal).toBe('recovery-revoked')
    expect(recoveryPlan([...human, bound], 1)?.refusal).toBe('external-execution')
  })

  it('falls through to an eligible plan', () => {
    expect(recoveryPlan(human, 1)).toEqual({ humanSeq: 3 })
  })
})

describe('renderBootRecoveryPrompt', () => {
  it('states the interruption, the resume point, and the no-repeat rule', () => {
    const text = renderBootRecoveryPrompt('shutdown')
    expect(text).toHaveLength(1)
    expect(text[0]).toMatchObject({ type: 'text' })
    const value = text[0]?.type === 'text' ? text[0].text : ''
    expect(value).toContain('服务重启')
    expect(value).toContain('不要重复已经完成并验证过的步骤')
    expect(value).toContain('方向性决策')
  })
})

describe('renderBootRecoverySummary', () => {
  /** One settled pass whose fields each test overrides as needed. */
  const settled: BootRecoveryReport = {
    scanned: 7,
    candidates: 2,
    continued: 1,
    continuedSessionIds: [brandString<SessionId>('session-a')],
    skipped: [
      { sessionId: brandString<SessionId>('session-b'), reason: 'settled' },
      { sessionId: brandString<SessionId>('session-c'), reason: 'settled' },
      { sessionId: brandString<SessionId>('session-d'), reason: 'subagent' },
      { sessionId: brandString<SessionId>('session-e'), reason: 'archived' },
    ],
    failures: 0,
    truncated: false,
  }

  it('counts every skip reason and names the continued Sessions', () => {
    expect(renderBootRecoverySummary(settled))
      .toBe('boot recovery: scanned=7 eligible=2 continued=1 skipped={archived:1,subagent:1,settled:2} continued=[session-a]')
  })

  it('names the continuation budget and its progress guard', () => {
    expect(renderBootRecoverySummary({
      ...settled,
      continued: 0,
      continuedSessionIds: [],
      skipped: [
        { sessionId: brandString<SessionId>('session-f'), reason: 'max-per-request' },
        { sessionId: brandString<SessionId>('session-g'), reason: 'no-progress' },
      ],
    })).toBe('boot recovery: scanned=7 eligible=2 continued=0 skipped={max-per-request:1,no-progress:1}')
  })

  it('marks failures and a pass stopped on its budget', () => {
    expect(renderBootRecoverySummary({
      ...settled,
      continued: 0,
      continuedSessionIds: [],
      skipped: [],
      failures: 1,
      truncated: true,
    })).toBe('boot recovery: scanned=7 eligible=2 continued=0 skipped={} failed=1 truncated')
  })
})

describe('BootRecovery pass', () => {
  it('runs one pass per instance and reports the same outcome', async () => {
    const stack = await freshRoot()
    await seed(stack.ctx, header('session-memo'), openTurn('work'))
    const first = await pass(stack)
    expect(first.continued).toBe(1)
    const agent = stack.ctx.agents.get(brandString<SessionId>('session-memo')) as Agent
    await agent.whenIdle()
    expect(await pass(stack)).toBe(first)
    expect(await continuations(stack.ctx, brandString<SessionId>('session-memo'))).toHaveLength(1)
  })

  it('is what a booted Session Controller runs', async () => {
    const stack = await freshRoot()
    const meta = header('session-controller')
    // The wired plugin reads the wall clock, so this fixture is recent.
    await seed(stack.ctx, meta, openTurn('work through the controller', 1, Date.now() - 10_000))
    const controller = await createSessionTestController(stack.ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/workspace',
      bootRecovery: { enabled: true, delayMs: 0, windowMs: POLICY.windowMs, maxSessions: 10, maxPerRequest: 1 },
    })
    const report = await controller.recoverInterruptedTurns(new AbortController().signal)
    expect(report).toMatchObject({ candidates: 1, continued: 1 })
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(1)
  })

  it('continues one crash-orphaned turn, then leaves the settled Session alone', async () => {
    const stack = await freshRoot()
    const meta = header('session-crash')
    await seed(stack.ctx, meta, openTurn('unfinished work'))
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 1, failures: 0 })
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const recorded = await continuations(stack.ctx, meta.id)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.data.source).toMatchObject({ kind: 'boot-recovery', humanSeq: 3, reason: 'interrupted' })
    expect(stack.adapter.requests).toHaveLength(1)
    // The interrupted turn was balanced, the recovery turn ran, and nothing looped.
    const events = (await stack.ctx.sessionQuery.readSession(meta.id)).events
    expect(events.filter(event => event.type === 'turn/end').map(event => event.type)).toHaveLength(2)
    // The settled log proves the recovery turn ran; no second continuation exists.
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(1)
  })

  it('continues a graceful Host shutdown', async () => {
    const stack = await freshRoot()
    const meta = header('session-shutdown')
    await seed(stack.ctx, meta, settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } }))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 1, continued: 1 })
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const recorded = await continuations(stack.ctx, meta.id)
    expect(recorded[0]?.data.source).toMatchObject({ kind: 'boot-recovery', reason: 'shutdown' })
  })

  it('does not reopen a completed, cancelled, or empty Session', async () => {
    const stack = await freshRoot()
    const cases: readonly [string, readonly SessionEvent[]][] = [
      ['session-completed', settledTurn({ kind: 'completed' })],
      ['session-cancelled', settledTurn({ kind: 'aborted', reason: { kind: 'user' } })],
      ['session-failed', settledTurn({ kind: 'error', error: { code: 'RATE_LIMIT', message: 'slow' } })],
      ['session-empty', []],
    ]
    for (const [id, events] of cases) await seed(stack.ctx, header(id), events)
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: cases.length, candidates: 0, continued: 0 })
    expect(report.skipped.map(entry => entry.reason).sort()).toEqual(['settled', 'settled', 'settled', 'settled'])
    for (const [id] of cases) expect(await continuations(stack.ctx, brandString<SessionId>(id))).toHaveLength(0)
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('leaves an interruption older than the window alone', async () => {
    const stack = await freshRoot()
    const meta = header('session-old')
    await seed(stack.ctx, meta, openTurn('old work', 1, NOW - 45 * 60_000))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'outside-window' }])
  })

  it('stops a continuation the Host killed before the model did any work', async () => {
    const stack = await freshRoot()
    const meta = header('session-marker')
    // A Host killed during its own continuation leaves exactly this shape: the
    // recovery message claimed by an open turn, with the human request before it
    // and no durable step of model work after the message.
    await seed(stack.ctx, meta, logAt(NOW, [
      ...settledTurn({ kind: 'completed' }, 'long task'),
      ...offset([
        { type: 'turn/start', seq: SessionSeq(0), time: NOW, data: { turn: 2 } },
        stepStart(2, 1, 1),
        continuationMessage(3, 2),
      ], 6),
    ]))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 1, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'no-progress' }])
    expect(stack.notices.at(-1)).toBe('boot recovery: scanned=1 eligible=1 continued=0 skipped={no-progress:1}')
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('leaves the settled log alone on the next Host generation', async () => {
    const first = await freshRoot()
    const meta = header('session-generation')
    await seed(first.ctx, meta, openTurn('long task'))
    expect((await pass(first)).continued).toBe(1)
    const agent = first.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const dir = first.dir
    await first.ctx.fiber.dispose()
    roots.splice(roots.indexOf(first.ctx), 1)

    const reopened = await mount(dir, new MockAdapter([textResponse('again')]))
    const report = await pass(reopened)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(await continuations(reopened.ctx, meta.id)).toHaveLength(1)
    expect(reopened.adapter.requests).toHaveLength(0)
  })

  it('skips a subagent Session', async () => {
    const stack = await freshRoot()
    const meta = header('child-session', { origin: 'subagent', parentSession: brandString<SessionId>('parent') })
    await seed(stack.ctx, meta, openTurn('delegated work'))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'subagent' }])
  })

  it('stops at its Session budget', async () => {
    const stack = await freshRoot()
    for (const id of ['budget-a', 'budget-b']) await seed(stack.ctx, header(id), openTurn('work'))
    const report = await passWith(stack, { maxSessions: 1 })
    expect(report).toMatchObject({ continued: 1, truncated: true })
    expect(stack.notices.at(-1)).toBe('boot recovery: scanned=1 eligible=1 continued=1 skipped={} truncated continued=[budget-a]')
  })

  it('keeps two interrupted Sessions independent', async () => {
    const adapter = new MockAdapter([textResponse('a'), textResponse('b')])
    const stack = await freshRoot(adapter)
    await seed(stack.ctx, header('session-a'), openTurn('work a'))
    await seed(stack.ctx, header('session-b'), settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } }))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 2, continued: 2, failures: 0 })
    await Promise.all([...stack.ctx.agents.list()].map(agent => agent.whenIdle()))
    expect(await continuations(stack.ctx, brandString<SessionId>('session-a'))).toHaveLength(1)
    expect(await continuations(stack.ctx, brandString<SessionId>('session-b'))).toHaveLength(1)
  })

  it('continues a Host-ended turn a later resume stamped with an end seed', async () => {
    const stack = await freshRoot()
    const meta = header('session-end-seed')
    const ended = settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    await seed(stack.ctx, meta, [...ended, ...offset([endSeed()], ended.length)])
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 1, failures: 0 })
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(1)
  })

  it('continues a Host-ended turn whose start a probe window cannot see', async () => {
    const stack = await freshRoot()
    const meta = header('session-long-turn')
    const ended = longTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    await seed(stack.ctx, meta, [...ended, ...offset([endSeed()], ended.length)])
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 1, failures: 0 })
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(1)
  })

  it('continues past the self-check prompt the Host queued as it stopped', async () => {
    // The production shape: a disposed turn, the queued turn guard, an end seed.
    const adapter = new MockAdapter([textResponse('self-check'), textResponse('recovered')])
    const stack = await freshRoot(adapter)
    const meta = header('session-turn-guard')
    const ended = settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    await seed(stack.ctx, meta, [
      ...ended,
      ...offset([queuedNextTurn(queuedTurnGuard())], ended.length),
      ...offset([endSeed()], ended.length + 1),
    ])
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 1, failures: 0 })
    expect(report.skipped).toEqual([])
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const recorded = await continuations(stack.ctx, meta.id)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.data.source).toMatchObject({ kind: 'boot-recovery', humanSeq: 3, reason: 'shutdown' })
    // The queued guard runs first, then the recovery prompt; nothing is lost.
    expect(adapter.requests).toHaveLength(2)
  })

  it("leaves a Session whose queued next turn is a person's message alone", async () => {
    const stack = await freshRoot()
    const meta = header('session-human-queued')
    const ended = settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    await seed(stack.ctx, meta, [...ended, ...offset([queuedNextTurn(queuedHuman())], ended.length)])
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'busy' }])
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(0)
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('leaves a turn the person cancelled alone', async () => {
    const stack = await freshRoot()
    const meta = header('session-user-stop')
    await seed(stack.ctx, meta, settledTurn({ kind: 'aborted', reason: { kind: 'user' } }))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'settled' }])
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('leaves a completed turn alone even when its window cannot see the start', async () => {
    const stack = await freshRoot()
    const meta = header('session-completed-long')
    const completed = longTurn({ kind: 'completed' })
    await seed(stack.ctx, meta, [...completed, ...offset([endSeed()], completed.length)])
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'settled' }])
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('stops when the Host stops again after a recovery that made no progress', async () => {
    const stack = await freshRoot()
    const meta = header('session-killed-again')
    // The request was continued once; the Host stopped again before the model
    // produced a durable step for that continuation, so continuing would only
    // repeat the same restart.
    await seed(stack.ctx, meta, logAt(NOW,
      settledTurn({ kind: 'completed' }, 'human request'),
      recoveryTurn(2, 3, false),
      [endSeed()],
    ))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 1, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'no-progress' }])
    expect(stack.notices.at(-1)).toBe('boot recovery: scanned=1 eligible=1 continued=0 skipped={no-progress:1}')
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('continues the same human request again after a second Host stop', async () => {
    const stack = await freshRoot()
    const meta = header('session-second-stop')
    // One continuation is already durable and the recovery turn it carried did
    // real work before the Host ended it: the budget is not spent and the guard
    // passes, so this interruption is continued instead of waiting for a person.
    await seed(stack.ctx, meta, logAt(NOW,
      settledTurn({ kind: 'completed' }, 'human request'),
      recoveryTurn(2, 3, true),
      [endSeed()],
    ))
    const report = await pass(stack)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 1, failures: 0 })
    expect(report.skipped).toEqual([])
    expect(stack.notices.at(-1))
      .toBe('boot recovery: scanned=1 eligible=1 continued=1 skipped={} continued=[session-second-stop]')
    const agent = stack.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const recorded = await continuations(stack.ctx, meta.id)
    expect(recorded).toHaveLength(2)
    expect(recorded[1]?.data.source).toMatchObject({ kind: 'boot-recovery', humanSeq: 3, reason: 'shutdown' })
  })

  it('continues a second real Host stop of the same request', async () => {
    // Generation 1: the Host stops for real while the recovery turn is running,
    // after the model has already produced a durable step.
    const first = await freshRoot(new MockAdapter([
      toolCallResponse('call-progress', 'bash', { command: 'true' }),
      'hang',
    ]))
    const meta = header('session-two-restarts')
    const ended = settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } })
    await seed(first.ctx, meta, [...ended, ...offset([endSeed()], ended.length)])
    expect((await pass(first)).continued).toBe(1)
    await until(() => first.adapter.requests.length >= 2)
    await first.ctx.fiber.dispose()
    roots.splice(roots.indexOf(first.ctx), 1)
    // Generation 2 reads the log the stopped Host left: the recovery turn was
    // aborted by the Host after real work, so the request may be continued again.
    const reopened = await mount(first.dir, new MockAdapter([textResponse('again')]))
    const report = await pass(reopened)
    expect(report).toMatchObject({ candidates: 1, continued: 1, failures: 0 })
    expect(report.skipped).toEqual([])
    const agent = reopened.ctx.agents.get(meta.id) as Agent
    await agent.whenIdle()
    const recorded = await continuations(reopened.ctx, meta.id)
    expect(recorded).toHaveLength(2)
    expect(recorded.map(event => event.data.source)).toEqual([
      { kind: 'boot-recovery', humanSeq: 3, reason: 'shutdown' },
      { kind: 'boot-recovery', humanSeq: 3, reason: 'shutdown' },
    ])
  })

  it('stops a request that spent its continuation budget', async () => {
    const stack = await freshRoot()
    const meta = header('session-budget')
    await seed(stack.ctx, meta, logAt(NOW,
      settledTurn({ kind: 'completed' }, 'human request'),
      recoveryTurn(2, 3, true),
      recoveryTurn(3, 3, true),
      recoveryTurn(4, 3, true),
      [endSeed()],
    ))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 1, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'max-per-request' }])
    expect(stack.notices.at(-1))
      .toBe('boot recovery: scanned=1 eligible=1 continued=0 skipped={max-per-request:1}')
    // The three continuations already in the log are untouched.
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(3)
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('leaves a turn a person stopped alone even with budget and progress left', async () => {
    const stack = await freshRoot()
    const meta = header('session-person-stop')
    await seed(stack.ctx, meta, logAt(NOW,
      settledTurn({ kind: 'completed' }, 'human request'),
      recoveryTurn(2, 3, true, { kind: 'aborted', reason: { kind: 'user' } }),
      [endSeed()],
    ))
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 0, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'settled' }])
    expect(await continuations(stack.ctx, meta.id)).toHaveLength(1)
    expect(stack.adapter.requests).toHaveLength(0)
  })

  it('uses the deployment default of three continuations per human request', async () => {
    const stack = await freshRoot()
    const wall = Date.now() - 10_000
    const under = header('default-under')
    const over = header('default-over')
    // Two continuations are still inside the default bound; three spend it.
    await seed(stack.ctx, under, logAt(wall,
      settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } }, 'human request'),
      recoveryTurn(2, 3, true),
      recoveryTurn(3, 3, true),
      [endSeed()],
    ))
    await seed(stack.ctx, over, logAt(wall,
      settledTurn({ kind: 'aborted', reason: { kind: 'disposed' } }, 'human request'),
      recoveryTurn(2, 3, true),
      recoveryTurn(3, 3, true),
      recoveryTurn(4, 3, true),
      [endSeed()],
    ))
    // The wired plugin resolves the config defaults itself, so pinning both ends
    // pins the shipped bound: two continuations continue, three do not.
    const controller = await createSessionTestController(stack.ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/workspace',
      bootRecovery: { enabled: true, delayMs: 0 },
    })
    const report = await controller.recoverInterruptedTurns(new AbortController().signal)
    expect(report.continuedSessionIds).toEqual([under.id])
    expect(report.skipped).toEqual([{ sessionId: over.id, reason: 'max-per-request' }])
    const agent = stack.ctx.agents.get(under.id) as Agent
    await agent.whenIdle()
    expect(await continuations(stack.ctx, under.id)).toHaveLength(3)
  })

  it('reports one summary line per pass', async () => {
    const stack = await freshRoot()
    await seed(stack.ctx, header('summary-continued'), openTurn('work'))
    await seed(stack.ctx, header('summary-delegated', { origin: 'subagent' }), openTurn('delegated'))
    await seed(stack.ctx, header('summary-settled'), settledTurn({ kind: 'completed' }))
    await pass(stack)
    expect(stack.notices).toEqual([
      'boot recovery: scanned=3 eligible=1 continued=1 skipped={settled:1,subagent:1} continued=[summary-continued]',
    ])
  })

  it('reports a pass whose continuations all failed', async () => {
    const stack = await freshRoot()
    for (const id of ['failure-a', 'failure-b']) await seed(stack.ctx, header(id), openTurn('work'))
    const failing = new BootRecovery(
      stack.ctx,
      async () => ({ error: { code: 'gateway/internal', message: 'no resume', data: {} } } as never),
      POLICY,
      () => NOW + 1_000,
      line => stack.notices.push(line),
    )
    const report = await failing.run(new AbortController().signal)
    expect(report).toMatchObject({ candidates: 2, continued: 0, failures: 2 })
    expect(stack.notices).toEqual(['boot recovery: scanned=2 eligible=2 continued=0 skipped={} failed=2'])
  })

  it('reports a pass its boot cancelled between Sessions', async () => {
    const stack = await freshRoot()
    for (const id of ['abort-a', 'abort-b']) await seed(stack.ctx, header(id), openTurn('work'))
    const boot = new AbortController()
    const recovery = new BootRecovery(
      stack.ctx,
      async () => {
        boot.abort()
        return { error: { code: 'gateway/internal', message: 'aborted resume', data: {} } } as never
      },
      POLICY,
      () => NOW + 1_000,
      line => stack.notices.push(line),
    )
    const report = await recovery.run(boot.signal)
    expect(report).toMatchObject({ scanned: 1, candidates: 1, continued: 0, failures: 1, truncated: true })
    expect(stack.notices).toEqual(['boot recovery: scanned=1 eligible=1 continued=0 skipped={} failed=1 truncated'])
  })

  it('reports a pass cancelled before its first scan', async () => {
    const stack = await freshRoot()
    await seed(stack.ctx, header('grace'), openTurn('work'))
    const recovery = new BootRecovery(
      stack.ctx,
      resumer(stack.ctx),
      { ...POLICY, delayMs: 60_000 },
      () => NOW + 1_000,
      line => stack.notices.push(line),
    )
    const boot = new AbortController()
    const settled = recovery.run(boot.signal)
    boot.abort()
    await expect(settled).resolves.toMatchObject({ scanned: 0, continued: 0 })
    expect(stack.notices).toEqual(['boot recovery: pass cancelled before its first scan'])
  })

  it('prints the summary on the host console, where the service journal reads it', async () => {
    const stack = await freshRoot()
    await seed(stack.ctx, header('console-line'), openTurn('work'))
    const lines: string[] = []
    const printed = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    })
    try {
      // No injected sink: the deployment's own default must reach the console.
      await new BootRecovery(stack.ctx, resumer(stack.ctx), POLICY, () => NOW + 1_000)
        .run(new AbortController().signal)
    } finally {
      printed.mockRestore()
    }
    expect(lines).toEqual(['boot recovery: scanned=1 eligible=1 continued=1 skipped={} continued=[console-line]'])
  })
})
