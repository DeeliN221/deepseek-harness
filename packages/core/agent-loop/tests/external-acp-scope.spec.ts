import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { agentEvents as hostAgentEvents, type Agent, type AgentDriverProvider, type AgentStatus } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { FILE_REFERENCE_PROMPT } from '@deepseek-ai/dsh-file-reference'
import LocalFileReferenceService from '@deepseek-ai/dsh-file-reference-local'

type ExternalEvent = { id: string; type: string; data: Record<string, unknown> }
type BindingKey = string | { id?: string; dshSessionId?: string; sessionId?: string }
type Binding = {
  id: string
  dshSessionId: string
  engine: string
  modelId: string
  displayName: string
  userId: string
  device: string
  state: string
}

const driverSource = process.env['DSH_ACP_DRIVER_SOURCE']
const inputsPresent = driverSource !== undefined

const FILE_REFERENCE_SECTION = 'context:file-reference'
const PROBE_TOOL = 'scope-probe'
const PROBE_SECTION = 'scope:probe'

function sessionId(name: string): SessionId {
  return brandString<SessionId>(name)
}

function probeTool(label: string) {
  return defineContentToolFixture({
    name: PROBE_TOOL, description: `probe owned by ${label}`, parameters: {},
    execute: async () => [{ type: 'text', text: `output from ${label}` }],
  })
}

async function world() {
  const modulePath = driverSource!
  const { createAcpDriverProvider } = await import(modulePath) as {
    createAcpDriverProvider: (dependencies: Record<string, unknown>) => AgentDriverProvider
  }

  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(LocalFileReferenceService, {})
  ctx.tools.register(defineContentToolFixture({
    name: 'read', description: 'Read a file', parameters: {}, execute: async () => [{ type: 'text', text: 'contents' }],
  }))

  const listeners = new Map<string, (event: ExternalEvent) => void>()
  const bindings = new Map<string, Binding>()
  const lookupBinding = (key: BindingKey): Binding | undefined => {
    const id = typeof key === 'string' ? key : key.dshSessionId ?? key.sessionId ?? key.id
    if (id === undefined) return undefined
    return bindings.get(id) ?? [...bindings.values()].find(binding => binding.dshSessionId === id)
  }
  // Plugin-owned scope and event copies would be foreign to this Host: the driver must never call them.
  const foreignCalls: string[] = []
  ctx.agents.registerDriver('acp', createAcpDriverProvider({
    lookupBinding,
    subscribe: (binding: Binding, receive: (event: ExternalEvent) => void) => {
      listeners.set(binding.id, receive)
      return () => { listeners.delete(binding.id) }
    },
    manager: {
      prompt: async (binding: Binding) => { listeners.get(binding.id)?.({ id: binding.id, type: 'turn_finished', data: { stopReason: 'end_turn' } }) },
      waitForTurn: async () => {},
      cancel: async () => {},
    },
    runtime: {
      createScope: () => { foreignCalls.push('createScope'); throw new Error('foreign createScope called') },
      agentEvents: () => { foreignCalls.push('agentEvents'); throw new Error('foreign agentEvents called') },
      AssistantStreamAccumulator, BlockAssembler, createAssistantMessage, createToolResultMessage, appendPluginRecord,
    },
  }))

  const statuses = new Map<string, AgentStatus[]>()
  const compose = (label: string, engine: string | undefined) => (agentCtx: Context, agent: Agent): void => {
    agentCtx.tools.register(probeTool(label))
    agentCtx.systemPrompt.section({ name: PROBE_SECTION, order: agentCtx.systemPrompt.getSectionOrder('FILE_REFERENCE'), text: `probe ${label}` })
    statuses.set(label, [])
    agentCtx.on('agent/status', ({ status }) => { statuses.get(label)!.push(status) })
    if (engine !== undefined) {
      agent.session.append('execution/model-confirmed', { execution: 'acp', provider: `acp:${engine}`, model: 'claude', displayName: 'Claude' })
    }
  }
  const createNative = (name: string) =>
    ctx.agents.create({ sessionId: sessionId(name), agentOptions: {}, setup: compose(name, undefined) })
  const createAcp = (name: string, engine: string, setup = compose(name, engine)) => {
    bindings.set(name, { id: `external-${name}`, dshSessionId: name, engine, modelId: 'claude', displayName: 'Claude', userId: 'owner', device: 'nas', state: 'idle' })
    return ctx.agents.create({ sessionId: sessionId(name), agentOptions: { execution: 'acp', provider: `acp:${engine}`, model: 'claude' }, setup })
  }
  const assemble = async (agent?: Agent) => {
    const assembly = await ctx.systemPrompt.assemble(agent === undefined ? {} : { scope: agent })
    return {
      sections: assembly.sections.map(section => section.name),
      fileReferences: renderPrompt(assembly).split(FILE_REFERENCE_PROMPT).length - 1,
    }
  }
  const expectAbsent = async (agent: Agent | undefined, names: readonly string[]): Promise<void> => {
    const assembly = await assemble(agent)
    for (const name of names) expect(assembly.sections).not.toContain(name)
    expect(assembly.fileReferences).toBe(0)
  }
  const expectFileReference = async (agent: Agent): Promise<void> => {
    const assembly = await assemble(agent)
    expect(assembly.fileReferences).toBe(1)
    expect(assembly.sections.filter(name => name === FILE_REFERENCE_SECTION)).toHaveLength(1)
  }
  return { ctx, statuses, listeners, foreignCalls, createNative, createAcp, compose, expectAbsent, expectFileReference }
}

describe.skipIf(!inputsPresent)('real ACP driver agent scope ownership', () => {
  it('owns every simultaneously live agent by its exact Host scope and gives each its own prompt', async () => {
    const h = await world()
    const native = await h.createNative('native-owner')
    const first = await h.createAcp('acp-first', 'agy', () => {})
    expect(h.ctx.agents.get(first.agent.id)).toBe(first.agent)
    const second = await h.createAcp('acp-second', 'copilot', () => {})

    expect(h.ctx.agents.get(first.agent.id)).toBe(first.agent)
    expect(h.ctx.agents.get(second.agent.id)).toBe(second.agent)
    expect(first.agent.id).not.toBe(second.agent.id)
    for (const { agent } of [native, first, second]) {
      expect(scopeOf(agent.ctx)).toBe(agent)
      await h.expectFileReference(agent)
    }
    await h.expectAbsent(undefined, [FILE_REFERENCE_SECTION])
    expect(h.foreignCalls).toEqual([])
  })

  it('isolates scoped tools, sections and listeners, rejects duplicates, and unwinds on dispose and recreate', async () => {
    const h = await world()
    const native = await h.createNative('native-owner')
    const first = await h.createAcp('acp-first', 'agy')
    const second = await h.createAcp('acp-second', 'copilot')

    expect(h.ctx.tools.get(PROBE_TOOL)).toBeUndefined()
    const firstProbe = h.ctx.tools.get(PROBE_TOOL, first.agent)
    const secondProbe = h.ctx.tools.get(PROBE_TOOL, second.agent)
    expect(firstProbe?.description).toBe('probe owned by acp-first')
    expect(secondProbe?.description).toBe('probe owned by acp-second')
    expect(firstProbe).not.toBe(secondProbe)
    expect(h.ctx.tools.get(PROBE_TOOL, native.agent)?.description).toBe('probe owned by native-owner')

    hostAgentEvents(h.ctx, first.agent).emit('agent/status', { status: 'idle' })
    expect(h.statuses.get('acp-first')).toHaveLength(1)
    expect(h.statuses.get('acp-second')).toEqual([])
    expect(h.statuses.get('native-owner')).toEqual([])
    hostAgentEvents(h.ctx, second.agent).emit('agent/status', { status: 'idle' })
    expect(h.statuses.get('acp-first')).toHaveLength(1)
    expect(h.statuses.get('acp-second')).toHaveLength(1)

    const probeSection = {
      name: PROBE_SECTION, order: first.agent.ctx.systemPrompt.getSectionOrder('FILE_REFERENCE'), text: 'again',
    }
    expect(() => first.agent.ctx.systemPrompt.section(probeSection)).toThrow('already registered')
    expect(() => second.agent.ctx.systemPrompt.section({ ...probeSection, name: FILE_REFERENCE_SECTION })).toThrow('already registered')
    await h.expectFileReference(first.agent)

    await first.dispose()
    expect(h.ctx.agents.get(first.agent.id)).toBeUndefined()
    expect(h.ctx.tools.get(PROBE_TOOL, first.agent)).toBeUndefined()
    await h.expectAbsent(first.agent, [FILE_REFERENCE_SECTION, PROBE_SECTION])
    expect(h.ctx.tools.get(PROBE_TOOL, second.agent)?.description).toBe('probe owned by acp-second')
    await h.expectFileReference(second.agent)

    const recreated = await h.createAcp('acp-first', 'agy')
    expect(recreated.agent).not.toBe(first.agent)
    expect(scopeOf(recreated.agent.ctx)).toBe(recreated.agent)
    await h.expectFileReference(recreated.agent)
    expect(h.ctx.tools.get(PROBE_TOOL, recreated.agent)?.description).toBe('probe owned by acp-first')

    await second.dispose()
    await recreated.dispose()
    await native.dispose()
    expect(h.ctx.agents.list()).toEqual([])
    await h.expectAbsent(undefined, [FILE_REFERENCE_SECTION, PROBE_SECTION])
    expect(h.ctx.tools.get(PROBE_TOOL)).toBeUndefined()
    expect(h.foreignCalls).toEqual([])
  })

  it('routes the driver\'s own events through the Host registry to its scope only and leaves no listeners', async () => {
    const h = await world()
    const first = await h.createAcp('acp-first', 'agy')
    const second = await h.createAcp('acp-second', 'copilot')

    first.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
    await first.agent.whenIdle()
    expect(h.statuses.get('acp-first')).toEqual(['running', 'idle'])
    expect(h.statuses.get('acp-second')).toEqual([])
    // The external listener is mounted only while a prompt is active.
    expect(h.listeners.size).toBe(0)

    await first.dispose()
    await second.dispose()
    expect(h.listeners.size).toBe(0)
    expect(h.foreignCalls).toEqual([])
  })

  it('rolls back scope registrations when a later agent/created listener throws', async () => {
    const h = await world()
    const survivor = await h.createAcp('acp-survivor', 'agy')
    let failing = true
    h.ctx.on('agent/created', ({ agent }) => {
      if (failing && agent.id === 'acp-rolled-back') throw new Error('created listener failed')
      return undefined
    })
    const captured: { agent?: Agent } = {}
    const compose = h.compose('acp-rolled-back', 'copilot')

    await expect(h.createAcp('acp-rolled-back', 'copilot', (agentCtx, agent) => {
      captured.agent = agent
      compose(agentCtx, agent)
    })).rejects.toThrow('created listener failed')

    const doomed = captured.agent!
    expect(doomed).toBeDefined()
    expect(h.ctx.agents.get(sessionId('acp-rolled-back'))).toBeUndefined()
    expect(h.ctx.tools.get(PROBE_TOOL, doomed)).toBeUndefined()
    await h.expectAbsent(doomed, [FILE_REFERENCE_SECTION, PROBE_SECTION])
    expect(h.ctx.agents.get(survivor.agent.id)).toBe(survivor.agent)
    await h.expectFileReference(survivor.agent)

    failing = false
    const fresh = await h.createAcp('acp-rolled-back', 'copilot')
    expect(scopeOf(fresh.agent.ctx)).toBe(fresh.agent)
    await h.expectFileReference(fresh.agent)
    expect(h.ctx.tools.get(PROBE_TOOL, fresh.agent)?.description).toBe('probe owned by acp-rolled-back')
    await fresh.dispose()
    await survivor.dispose()
    await h.expectAbsent(undefined, [FILE_REFERENCE_SECTION, PROBE_SECTION])
  })
})
