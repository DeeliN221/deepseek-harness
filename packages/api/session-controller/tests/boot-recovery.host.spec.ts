/**
 * Boot continuation of turns a Host stop interrupted: durable eligibility,
 * exactly one continuation per human request, and the real resume path.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BootRecovery,
  interruptedTurn,
  recoveryPlan,
  renderBootRecoveryPrompt,
} from '../src/boot-recovery.ts'
import type { BootRecoveryPolicy } from '../src/boot-recovery.ts'
import { createSessionTestController } from './test-remote.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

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
  const recovery = new BootRecovery(
    ctx,
    async (sessionId) => {
      try {
        const handle = await ctx.agentLoop.resume(ctx, {
          resumeSessionId: sessionId,
          agentOptions: { provider: 'mock', model: 'mock' },
        })
        return { agent: handle.agent }
      } catch (error: unknown) {
        return { error: { code: 'gateway/internal', message: String(error), data: {} } as never }
      }
    },
    POLICY,
    () => NOW + 1_000,
  )
  return { ctx, adapter, dir, recovery }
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

/** The policy every test uses unless it overrides one field. */
const POLICY: BootRecoveryPolicy = { delayMs: 0, windowMs: 30 * 60_000, maxSessions: 10, maxPerRequest: 1 }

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
  const ctx = stack.ctx
  const recovery = new BootRecovery(
    ctx,
    async (sessionId) => {
      const handle = await ctx.agentLoop.resume(ctx, {
        resumeSessionId: sessionId,
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      return { agent: handle.agent }
    },
    { ...POLICY, ...overrides },
    () => NOW + 1_000,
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

  it('refuses one human request that already carries its continuation', () => {
    const continued: SessionEvent = {
      type: 'user/message',
      seq: SessionSeq(5),
      time: NOW,
      surfaceOp: 'append',
      data: createUserMessage({
        content: [{ type: 'text', text: 'continue' }],
        source: { kind: 'boot-recovery', humanSeq: 3, reason: 'interrupted' },
      }),
    }
    expect(recoveryPlan([...human, continued], 1)?.refusal).toBe('already-continued')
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

  it('refuses a log whose interruption already carries its continuation', async () => {
    const stack = await freshRoot()
    const meta = header('session-marker')
    // A Host killed during its own continuation leaves exactly this shape: the
    // recovery message claimed by an open turn, with the human request before it.
    await seed(stack.ctx, meta, [
      ...settledTurn({ kind: 'completed' }, 'long task'),
      ...offset([
        { type: 'turn/start', seq: SessionSeq(0), time: NOW, data: { turn: 2 } },
        { type: 'step/start', seq: SessionSeq(1), time: NOW, data: { turn: 2, step: 1 } },
        {
          type: 'user/message',
          seq: SessionSeq(2),
          time: NOW,
          surfaceOp: 'append',
          data: createUserMessage({
            content: [{ type: 'text', text: 'continue' }],
            source: { kind: 'boot-recovery', humanSeq: 3, reason: 'interrupted' },
          }),
        },
      ], 6),
    ])
    const report = await pass(stack)
    expect(report).toMatchObject({ candidates: 1, continued: 0 })
    expect(report.skipped).toEqual([{ sessionId: meta.id, reason: 'already-continued' }])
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
})
