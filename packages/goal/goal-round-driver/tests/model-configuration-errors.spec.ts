import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import GoalService from '@deepseek-ai/dsh-goal'
import LlmRuntime, {
  boundContextSummary,
  createUserMessage,
  LlmAdapter,
  LlmError,
} from '@deepseek-ai/dsh-llm'
import type { ContextFormed, GenerateOptions, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm/types'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as driver from '../src/index.ts'

const max = brandString<ReasoningEffortId>('max')
const high = brandString<ReasoningEffortId>('high')

/** Adapter metadata changes independently of the Agent's explicit max selection. */
class CapabilityAdapter extends LlmAdapter {
  prepares = 0
  readonly requests: GenerateOptions[] = []
  supportsMax = false
  unknownModel = false
  /** Reject every preparation with this code, so a repeat cannot succeed. */
  alwaysFailCode: string | undefined
  beforePrepare: ((count: number) => void) | undefined
  readonly failures = new Map<number, LlmError>()
  response: ((count: number) => StreamChunk[]) | undefined

  override prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    this.prepares += 1
    this.beforePrepare?.(this.prepares)
    const failure = this.unknownModel
      ? new LlmError('The selected model is absent from the verified catalog', 'UNKNOWN_MODEL')
      : this.alwaysFailCode !== undefined
        // The retried set spans harness codes that are not provider failures
        // (a working directory or a credential), so the test widens the code
        // type instead of asserting this is a provider taxonomy member.
        ? new LlmError(`the turn failed with ${this.alwaysFailCode}`, this.alwaysFailCode as BuiltinLlmFailureCode)
        : this.failures.get(this.prepares)
    if (failure !== undefined) return Promise.reject(failure)
    const efforts = ['low', 'high', ...this.supportsMax ? ['max'] : []]
    return Promise.resolve({
      model: {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: efforts.map(id => ({ id: brandString<ReasoningEffortId>(id), name: id })) },
      },
      stream: options => this.stream(options),
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield* this.response?.(this.requests.length) ?? textResponse('working')
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function harness(maxRounds = 8) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(GoalService)
  await ctx.plugin(driver, { turnGuardMaxRounds: maxRounds })
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new CapabilityAdapter()
  ctx.llm.registerAdapter(['capability-test'], adapter)
  const agent = await ctx.agentLoop.create(brandString<SessionId>(`guard-config-${Math.random()}`), {
    provider: 'capability-test', model: 'group/test', reasoningEffort: max,
  })
  agent.model.select({ provider: 'capability-test', model: 'group/test', reasoningEffort: max })
  const rounds: number[] = []
  ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject === agent && message.source.kind === 'turn-guard') rounds.push(message.source.round)
  })
  return { ctx, agent, adapter, rounds }
}

async function humanTurn(agent: Agent, text = 'continue the task'): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  // whenIdle follows replacement activity promises, including guard turns started by idle listeners.
  await agent.whenIdle()
  expect(agent.status).toBe('idle')
  expect(agent.inbox.nextTurn).toHaveLength(0)
  expect(agent.inbox.nextStep).toHaveLength(0)
}

function errors(agent: Agent) {
  return agent.session.snapshotEvents().flatMap(event =>
    event.type === 'turn/end' && event.data.reason.kind === 'error' ? [event.data.reason.error] : [])
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'guard-test': { kind: 'guard-test' } & ContextFormed
  }
}

async function loadComposition(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./fixtures/turn-guard/', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-goal', GoalService],
    ['@deepseek-ai/dsh-goal-round-driver', driver],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
  ])
  // The resolver supplies current source modules; Loader still owns row activation and injections.
  const internal = ctx.loader.internal
  if (internal === undefined) throw new Error('Loader internal resolver is unavailable')
  ctx.loader.internal = {
    ...internal,
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  }
  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: new URL('cordis.yml', ctx.baseUrl).href },
  })
  await ctx.loader.await()
  return ctx
}

describe('turn guard model configuration errors', () => {
  it('retains one unsupported-effort error without replaying the human request or changing max', async () => {
    const test = await harness()
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(1)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.rounds).toEqual([])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' })])
    expect(test.agent.model.current()?.reasoningEffort).toBe(max)
    expect(test.ctx.goals.get(test.agent)).toBeUndefined()
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'tool/result')).toBe(false)
    expect(test.agent.session.snapshotEvents().some(event => event.type === 'request/header')).toBe(false)
  })

  it('stops UNKNOWN_MODEL after one prepare while preserving its structured error', async () => {
    const test = await harness()
    test.adapter.unknownModel = true
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(1)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.rounds).toEqual([])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNKNOWN_MODEL' })])
  })

  it('stops after guard round one fails its first preparation', async () => {
    const test = await harness()
    test.adapter.supportsMax = true
    test.adapter.beforePrepare = (count) => { if (count === 2) test.adapter.supportsMax = false }
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(2)
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.rounds).toEqual([1])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' })])
  })

  it('stops after a later step of an admitted guard round fails preparation', async () => {
    const test = await harness()
    test.adapter.supportsMax = true
    test.adapter.beforePrepare = (count) => { if (count === 3) test.adapter.supportsMax = false }
    test.adapter.response = count => count === 2 ? [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'block-end', index: 0, block: {
        type: 'tool-call', id: brandString<ToolCallId>('guard-continue'), name: 'turn_status', arguments: '{"status":"continue"}',
      } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ] : textResponse('working')
    const failedSteps: number[] = []
    test.ctx.on('agent/error', ({ agent, step }) => { if (agent === test.agent) failedSteps.push(step) })
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(3)
    expect(test.adapter.requests).toHaveLength(2)
    expect(test.rounds).toEqual([1])
    expect(failedSteps).toEqual([2])
    expect(test.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' && event.data.source.kind === 'turn-guard' ? [event.data.source.round] : [])).toEqual([1])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' })])
  })

  it('resumes ordinary self-checks after real human input when the same max selection works again', async () => {
    const test = await harness(2)
    await humanTurn(test.agent)
    expect(test.adapter.prepares).toBe(1)
    test.adapter.supportsMax = true
    await humanTurn(test.agent, 'the catalog has recovered; continue')

    expect(test.adapter.prepares).toBe(4)
    expect(test.adapter.requests).toHaveLength(3)
    expect(test.rounds).toEqual([1, 2])
    expect(test.adapter.requests.every(request => request.reasoningEffort === max)).toBe(true)
    expect(errors(test.agent)).toHaveLength(1)
  })

  it('allows a corrected selection and human input without waking on selection alone', async () => {
    const test = await harness(2)
    await humanTurn(test.agent)
    expect(test.adapter.prepares).toBe(1)
    test.agent.model.select({ provider: 'capability-test', model: 'group/test', reasoningEffort: high })
    await test.agent.whenIdle()
    expect(test.adapter.prepares).toBe(1)
    await humanTurn(test.agent, 'continue with the corrected selection')

    expect(test.adapter.prepares).toBe(4)
    expect(test.adapter.requests).toHaveLength(3)
    expect(test.adapter.requests.every(request => request.reasoningEffort === high)).toBe(true)
    expect(test.rounds).toEqual([1, 2])
  })

  it('does not rearm the failed human request when automatic input runs later', async () => {
    const test = await harness(2)
    await humanTurn(test.agent)
    expect(test.adapter.prepares).toBe(1)
    test.adapter.supportsMax = true
    test.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'an automatic notification' }],
      source: { kind: 'guard-test', form: 'notice', summary: boundContextSummary('automatic notification') },
    }))
    await test.agent.whenIdle()

    expect(test.adapter.prepares).toBe(2)
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.rounds).toEqual([])
  })

  it.each(['TRANSPORT', 'DISCOVERY_FAILED'] as const)('keeps the existing self-check policy for %s', async (code) => {
    const test = await harness(1)
    test.adapter.supportsMax = true
    test.adapter.failures.set(1, new LlmError('temporary provider failure', code))
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(2)
    expect(test.adapter.requests).toHaveLength(1)
    expect(test.rounds).toEqual([1])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code })])
  })

  it('keeps the existing goal error policy disarmed with an active durable phase', async () => {
    const test = await harness()
    test.ctx.goals.create(test.agent, { objective: 'finish the task', maxGoalRounds: 8 })
    await test.agent.whenIdle()
    // The goal scheduler checkpoints before starting its reserved round.
    await expect.poll(() => test.ctx.goals.get(test.agent)?.activation).toBe('disarmed')
    await test.agent.whenIdle()

    expect(test.adapter.prepares).toBe(1)
    expect(test.ctx.goals.get(test.agent)).toMatchObject({ phase: 'active', activation: 'disarmed', roundsStarted: 0 })
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' })])
    expect(test.agent.session.snapshotEvents().flatMap(event => event.type === 'goal/change' ? [event.data.operation] : []))
      .toEqual(['create'])
  })
})

describe('real Loader turn guard composition', () => {
  it('loads the driver row, preserves preflight failure, and resumes self-checks on human input', async () => {
    const ctx = await loadComposition()
    expect([...ctx.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)).toEqual([])
    expect([...ctx.loader.entries()].some(entry => entry.options.name === '@deepseek-ai/dsh-goal-round-driver')).toBe(true)
    const adapter = new CapabilityAdapter()
    ctx.llm.registerAdapter(['capability-test'], adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('loader-guard-config'), {
      provider: 'capability-test', model: 'group/test', reasoningEffort: max,
    })
    await humanTurn(agent)

    expect(adapter.prepares).toBe(1)
    expect(adapter.requests).toHaveLength(0)
    expect(errors(agent)).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_REASONING_EFFORT' })])
    expect(agent.model.current()?.reasoningEffort).toBe(max)
    expect(ctx.goals.get(agent)).toBeUndefined()

    adapter.supportsMax = true
    await humanTurn(agent, 'continue after the catalog recovered')
    expect(adapter.prepares).toBe(4)
    expect(adapter.requests).toHaveLength(3)
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'user/message' && event.data.source.kind === 'turn-guard' ? [event.data.source.round] : []))
      .toEqual([1, 2])
    expect(errors(agent)).toHaveLength(1)
  })
})

/** Text of every self-check prompt the host queued during this turn. */
function collectGuardPrompts(ctx: Context, agent: Agent): string[] {
  const texts: string[] = []
  ctx.on('agent/inbox/inserted', ({ agent: subject, message }) => {
    if (subject !== agent || message.source.kind !== 'turn-guard') return
    texts.push(message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
  })
  return texts
}

describe('turn guard deterministic failures', () => {
  it.each([
    'WORKING_DIRECTORY_NOT_FOUND',
    'WORKING_DIRECTORY_INVALID',
    'WORKING_DIRECTORY_UNAVAILABLE',
    'AUTH',
    'INVALID_REQUEST',
    'UNSUPPORTED_SCHEMA',
  ])('stops after one automatic round instead of the configured allowance on %s', async (code) => {
    const test = await harness()
    const prompts = collectGuardPrompts(test.ctx, test.agent)
    test.adapter.alwaysFailCode = code
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(2)
    expect(test.adapter.requests).toHaveLength(0)
    expect(test.rounds).toEqual([1])
    expect(errors(test.agent)).toEqual([
      expect.objectContaining({ code }),
      expect.objectContaining({ code }),
    ])
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('第 1/1 轮')
  })

  it('keeps the configured allowance for a failure a retry can survive', async () => {
    const test = await harness(2)
    const prompts = collectGuardPrompts(test.ctx, test.agent)
    test.adapter.alwaysFailCode = 'TRANSPORT'
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(3)
    expect(test.rounds).toEqual([1, 2])
    expect(prompts[0]).toContain('第 1/2 轮')
    expect(errors(test.agent)).toHaveLength(3)
  })

  it('restores the full allowance on a new human request after a deterministic failure', async () => {
    const test = await harness(2)
    test.adapter.alwaysFailCode = 'AUTH'
    await humanTurn(test.agent)
    expect(test.adapter.prepares).toBe(2)

    test.adapter.alwaysFailCode = 'TRANSPORT'
    await humanTurn(test.agent, 'credentials replaced; continue')
    expect(test.adapter.prepares).toBe(5)
    expect(errors(test.agent)).toHaveLength(5)
  })

  it('still suppresses every automatic round for a model configuration failure', async () => {
    const test = await harness()
    test.adapter.alwaysFailCode = 'UNKNOWN_MODEL'
    await humanTurn(test.agent)

    expect(test.adapter.prepares).toBe(1)
    expect(test.rounds).toEqual([])
    expect(errors(test.agent)).toEqual([expect.objectContaining({ code: 'UNKNOWN_MODEL' })])
  })
})
