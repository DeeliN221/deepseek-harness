import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { AgentModel, type Agent, type AgentDriver, type AgentDriverCapabilities, type AgentDriverInput } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createUnpublishedSession, MemorySessionDataService, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'

function archiveDriver(input: AgentDriverInput): AgentDriver {
  const driver: AgentDriver = {
    id: input.id, options: input.options, session: input.session,
    model: new AgentModel(input.projections.modelSelection, input.session, input.options),
    get scope() { return scope },
    get ctx() { return scope.ctx },
    status: 'idle',
    // Initialization restores interrupted input for every driver before setup, so
    // even an archive driver exposes the inbox restore entry point.
    inbox: { restoreInterrupted: vi.fn() } as unknown as Agent['inbox'],
    send: vi.fn(), followup: vi.fn(), steer: vi.fn(), inject: vi.fn(),
    cancel: vi.fn(), whenIdle: async () => {},
    runMaintenance: task => task(new AbortController().signal),
  }
  const scope = input.runtime.createScope(driver)
  return driver
}

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

/** An isolated child of `ctx` whose Memory-backed `sessionData` serves unpublished fixtures; `ctx`'s own provider is untouched. */
async function memoryFixtureContext(ctx: Context): Promise<Context> {
  const fixtureCtx = ctx.isolate('sessionData')
  await fixtureCtx.plugin(MemorySessionDataService)
  return fixtureCtx
}

function declaredDriver(declared: () => AgentDriverCapabilities | undefined) {
  return (input: AgentDriverInput): AgentDriver => {
    const driver = archiveDriver(input)
    Object.defineProperty(driver, 'capabilities', { get: declared, configurable: true })
    return driver
  }
}

it('snapshots Host-tool support from the constructed driver, not later mutation', async () => {
  const ctx = await harness()
  const mutableDeclaration = { hostTools: true }
  let declared: AgentDriverCapabilities | undefined = mutableDeclaration
  const readCapabilities = vi.fn(() => declared)
  ctx.agents.registerDriver('acp', { create: declaredDriver(readCapabilities) })
  const afterSetup = await ctx.agents.create({
    sessionId: brandString<SessionId>('declared-true'),
    agentOptions: { execution: 'acp' },
    setup: async () => {
      mutableDeclaration.hostTools = false
      declared = { hostTools: false }
      await Promise.resolve()
    },
  })
  expect(ctx.agents.supportsHostTools(afterSetup.agent)).toBe(true)
  mutableDeclaration.hostTools = true
  declared = mutableDeclaration
  expect(ctx.agents.supportsHostTools(afterSetup.agent)).toBe(true)
  mutableDeclaration.hostTools = false
  expect(ctx.agents.supportsHostTools(afterSetup.agent)).toBe(true)
  declared = undefined
  expect(ctx.agents.supportsHostTools(afterSetup.agent)).toBe(true)
  expect(readCapabilities).toHaveBeenCalledTimes(1)
  await afterSetup.dispose()
  expect(ctx.agents.supportsHostTools(afterSetup.agent)).toBe(false)

  for (const value of [undefined, {}, { hostTools: false }] as const) {
    declared = value
    const external = await ctx.agents.create({
      sessionId: brandString<SessionId>(`declared-${JSON.stringify(value) ?? 'absent'}`),
      agentOptions: { execution: 'acp' },
      setup: () => { declared = { hostTools: true } },
    })
    expect(ctx.agents.supportsHostTools(external.agent)).toBe(false)
    declared = { hostTools: true }
    expect(ctx.agents.supportsHostTools(external.agent)).toBe(false)
    await external.dispose()
  }
})

it('declares Host tools for native agents created or resumed despite an unbound execution', async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'dsh-driver-host-tools-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  const id = brandString<SessionId>('native-host-tools')
  const created = await ctx.agents.create({ sessionId: id, agentOptions: {} })
  expect(ctx.agents.executionOf(created.agent.session)).toBeUndefined()
  expect(ctx.agents.supportsHostTools(created.agent)).toBe(true)
  // An untouched blank has no durable log; record a real legacy model selection without a model call.
  created.agent.model.select({ provider: 'mock', model: 'legacy' })
  await created.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: id })
  expect(ctx.agents.executionOf(resumed.agent.session)).toBeUndefined()
  expect(ctx.agents.supportsHostTools(resumed.agent)).toBe(true)
  await resumed.dispose()
})

it.each([undefined, 'llm'] as const)('leaves native session logs unbound with execution %s', async (execution) => {
  const ctx = await harness()
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(`native-unbound-${execution ?? 'default'}`),
    agentOptions: execution === undefined ? {} : { execution },
  })
  expect(ctx.agents.executionOf(handle.agent.session)).toBeUndefined()
  expect(handle.agent.session.snapshotEvents()).toEqual([])
  await handle.dispose()
})

it('publishes external drivers through setup and disposes them when the provider unloads', async () => {
  const ctx = await harness()
  const constructed = vi.fn(archiveDriver)
  const owner = await ctx.plugin(Object.assign((inner: Context) => {
    inner.agents.registerDriver('acp', { create: constructed })
  }, { inject: ['agents'] }))
  const setup = vi.fn((_scope: Context, agent: Agent) => {
    expect(ctx.agents.get(agent.id)).toBeUndefined()
    expect(ctx.sessions.get(agent.id)).toBe(agent.session)
    expect(ctx.agents.executionOf(agent.session)).toBe('acp')
  })
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('external-create'), agentOptions: { execution: 'acp' },
    setup,
  })
  expect(constructed).toHaveBeenCalledTimes(1)
  expect(setup).toHaveBeenCalledTimes(1)
  expect(handle.agent).toBe(ctx.agents.get(handle.agent.id))
  expect(handle.agent.session.snapshotEvents().map(event => event.type)).toEqual(['execution/bound'])
  await owner.dispose()
  // oxlint-disable-next-line typescript/unbound-method -- the driver's cancel is a fixture spy inspected without invocation.
  expect(handle.agent.cancel).toHaveBeenCalledWith({ kind: 'disposed' }, { keepInbox: false })
  expect(ctx.agents.get(handle.agent.id)).toBeUndefined()
  expect(ctx.sessions.get(handle.agent.id)).toBeUndefined()
  await handle.dispose()
})

it('rolls back an external driver when setup fails and releases its provider listener', async () => {
  const ctx = await harness()
  const create = vi.fn(archiveDriver)
  const owner = await ctx.plugin(Object.assign((inner: Context) => {
    inner.agents.registerDriver('acp', { create })
  }, { inject: ['agents'] }))
  const id = brandString<SessionId>('external-setup-failure')
  await expect(ctx.agents.create({
    sessionId: id, agentOptions: { execution: 'acp' },
    setup: () => { throw new Error('setup rejected') },
  })).rejects.toThrow('setup rejected')
  const failedResult = create.mock.results[0]!
  if (failedResult.type !== 'return') throw new Error('the driver construction must return')
  const failedDriver = failedResult.value
  // oxlint-disable-next-line typescript/unbound-method -- the driver's cancel is a fixture spy inspected without invocation.
  expect(failedDriver.cancel).toHaveBeenCalledWith({ kind: 'disposed' }, { keepInbox: true })
  expect(ctx.agents.get(id)).toBeUndefined()
  expect(ctx.sessions.get(id)).toBeUndefined()
  const canceled = vi.mocked(failedDriver).cancel.mock.calls.length
  await owner.dispose()
  // oxlint-disable-next-line typescript/unbound-method -- the driver's cancel is a fixture spy inspected without invocation.
  expect(failedDriver.cancel).toHaveBeenCalledTimes(canceled)
})

it('disposes a scope minted by a driver whose construction then throws, before rejecting creation', async () => {
  const ctx = await harness()
  let disposals = 0
  const owner = await ctx.plugin(Object.assign((inner: Context) => {
    inner.agents.registerDriver('acp', {
      create(input) {
        const minted = input.runtime.createScope({})
        minted.ctx.effect(function* () { yield () => { disposals++ } }, 'test.minted')
        throw new Error('constructor failed after mint')
      },
    })
  }, { inject: ['agents'] }))
  onTestFinished(() => owner.dispose())
  const id = brandString<SessionId>('external-constructor-failure')
  await expect(ctx.agents.create({ sessionId: id, agentOptions: { execution: 'acp' } })).rejects.toThrow('constructor failed after mint')
  expect(disposals).toBe(1)
  expect(ctx.agents.get(id)).toBeUndefined()
  expect(ctx.sessions.get(id)).toBeUndefined()
})

it.each(['capabilities', 'hostTools'] as const)('disposes the minted scope when the %s getter throws, then allows a normal retry', async (property) => {
  const ctx = await harness()
  const id = brandString<SessionId>(`capability-getter-${property}`)
  const original = new Error(`readonly-${property}-getter-failed`)
  let faulty = true
  let sequence = 0
  const disposed: number[] = []
  const cleanupStarted = Promise.withResolvers<undefined>()
  const cleanupRelease = Promise.withResolvers<undefined>()
  onTestFinished(() => { cleanupRelease.resolve(undefined) })
  const published: Agent[] = []
  ctx.on('agent/created', ({ agent }) => { if (agent.id === id) published.push(agent) })
  ctx.agents.registerDriver('acp', {
    create(input) {
      const attempt = ++sequence
      const driver = archiveDriver(input)
      driver.scope.ctx.effect(function* () {
        yield async () => {
          if (attempt === 1) {
            cleanupStarted.resolve(undefined)
            await cleanupRelease.promise
          }
          disposed.push(attempt)
        }
      }, 'capability-getter.scope')
      if (faulty) {
        if (property === 'capabilities') {
          Object.defineProperty(driver, 'capabilities', { get() { throw original } })
        } else {
          const capabilities = { get hostTools(): boolean { throw original } }
          Object.defineProperty(driver, 'capabilities', { value: capabilities })
        }
      }
      return driver
    },
  })
  let rejected = false
  const outcome = ctx.agents.create({ sessionId: id, agentOptions: { execution: 'acp' } })
    .then(() => undefined, (error: unknown) => error)
    .finally(() => { rejected = true })
  await cleanupStarted.promise
  try {
    await new Promise<undefined>(resolve => setImmediate(() => { resolve(undefined) }))
    expect(rejected).toBe(false)
  } finally {
    cleanupRelease.resolve(undefined)
  }
  const failure = await outcome
  expect(failure).toBe(original)
  expect(disposed).toEqual([1])
  expect(published).toHaveLength(0)
  expect(ctx.agents.get(id)).toBeUndefined()
  expect(ctx.sessions.get(id)).toBeUndefined()
  faulty = false
  const retried = await ctx.agents.create({ sessionId: id, agentOptions: { execution: 'acp' } })
  expect(ctx.agents.get(id)).toBe(retried.agent)
  await retried.dispose()
  expect(disposed).toEqual([1, 2])
})

it('waits for every minted scope to quiesce before rejecting with the constructor error', async () => {
  const ctx = await harness()
  const firstGate = Promise.withResolvers<undefined>()
  const secondGate = Promise.withResolvers<undefined>()
  const entered: string[] = []
  const finished: string[] = []
  const owner = await ctx.plugin(Object.assign((inner: Context) => {
    inner.agents.registerDriver('acp', {
      create(input) {
        const first = input.runtime.createScope({})
        const second = input.runtime.createScope({})
        first.ctx.effect(function* () {
          yield async () => {
            entered.push('first')
            await firstGate.promise
            finished.push('first')
          }
        }, 'test.first')
        const disposeFirst = first.dispose.bind(first)
        first.dispose = async () => {
          await disposeFirst()
          throw new Error('first cleanup failed')
        }
        second.ctx.effect(function* () {
          yield async () => {
            entered.push('second')
            await secondGate.promise
            finished.push('second')
          }
        }, 'test.second')
        throw new Error('constructor failed after two mints')
      },
    })
  }, { inject: ['agents'] }))
  onTestFinished(() => owner.dispose())
  const id = brandString<SessionId>('external-two-mints')
  let settled = false
  const outcome = ctx.agents.create({ sessionId: id, agentOptions: { execution: 'acp' } })
    .then(() => new Error('created'), (error: unknown) => error)
    .finally(() => { settled = true })

  await vi.waitFor(() => { expect([...entered].sort()).toEqual(['first', 'second']) })
  firstGate.resolve(undefined)
  try {
    await vi.waitFor(() => { expect(finished).toEqual(['first']) })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(settled).toBe(false)
  } finally {
    secondGate.resolve(undefined)
  }
  const error = await outcome
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe('constructor failed after two mints')
  expect(finished).toEqual(['first', 'second'])
  expect(ctx.agents.get(id)).toBeUndefined()
  expect(ctx.sessions.get(id)).toBeUndefined()
})

it('rejects ACP creation without a provider and rejects seeded execution conflicts', async () => {
  const ctx = await harness()
  await expect(ctx.agents.create({
    sessionId: brandString<SessionId>('missing-driver'), agentOptions: { execution: 'acp' },
  })).rejects.toThrow('not active')
  const seed = await createUnpublishedSession(await memoryFixtureContext(ctx), { id: brandString<SessionId>('binding-seed') })
  seed.append('execution/bound', { execution: 'llm' })
  await expect(ctx.agents.create({
    sessionId: brandString<SessionId>('conflicting-driver'), seed: seed.snapshotEvents(), agentOptions: { execution: 'acp' },
  })).rejects.toThrow('conflicts')
})

it('resumes from durable ACP binding without replaying pending prompts and rejects legacy opt-in', async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'dsh-driver-seam-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  const create = vi.fn(archiveDriver)
  ctx.agents.registerDriver('acp', { create })
  const id = brandString<SessionId>('external-resume')
  const first = await ctx.agents.create({ sessionId: id, agentOptions: { execution: 'acp' } })
  first.agent.session.append('execution/model-confirmed', {
    execution: 'acp', provider: 'acp:copilot', model: 'claude', displayName: 'Claude',
  })
  first.agent.session.append('agent/inbox/spliced', {
    target: 'next-turn', start: 0, inserted: [createUserMessage({ content: [{ type: 'text', text: 'never resend' }], source: { kind: 'user' } })],
  })
  await first.dispose()
  await expect(ctx.agents.resume({ resumeSessionId: id, agentOptions: { execution: 'llm' } })).rejects.toThrow('conflicts')
  const resumed = await ctx.agents.resume({ resumeSessionId: id })
  expect(create).toHaveBeenCalledTimes(2)
  expect(create.mock.calls[1]![0].projections.inbox()['next-turn']).toHaveLength(1)
  expect(resumed.agent.model.current()).toEqual({
    execution: 'acp', provider: 'acp:copilot', model: 'claude', displayName: 'Claude',
  })
  // oxlint-disable-next-line typescript/unbound-method -- the driver fixture installs spies; inspected without invocation.
  expect(resumed.agent.send).not.toHaveBeenCalled()
  // oxlint-disable-next-line typescript/unbound-method -- the driver fixture installs spies; inspected without invocation.
  expect(resumed.agent.followup).not.toHaveBeenCalled()
  expect(resumed.agent.session.snapshotEvents().filter(event => event.type === 'execution/bound')).toHaveLength(1)
  await resumed.dispose()
  const legacyId = brandString<SessionId>('legacy-driver')
  const legacy = await createUnpublishedSession(await memoryFixtureContext(ctx), { id: legacyId })
  legacy.append('model/selection', { provider: 'mock', model: 'legacy' })
  const writer = await ctx.sessionPersistence.create(legacy.header)
  await writer.append(legacy.snapshotEvents())
  await writer.close()
  await expect(ctx.agents.resume({ resumeSessionId: legacyId, agentOptions: { execution: 'acp' } })).rejects.toThrow('conflicts')
  const restoredLegacy = await ctx.agents.resume({ resumeSessionId: legacyId })
  expect(ctx.agents.executionOf(restoredLegacy.agent.session)).toBeUndefined()
  expect(restoredLegacy.agent.session.snapshotEvents().some(event => event.type === 'execution/bound')).toBe(false)
  expect(restoredLegacy.agent.model.current()).toEqual({ provider: 'mock', model: 'legacy' })
  expect(create).toHaveBeenCalledTimes(2)
  await restoredLegacy.dispose()
})
