import { Service } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createMessage, createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, type SessionId, SessionLogOffset, type UserMessage } from '@deepseek-ai/dsh-session'
import type { Session as SessionInterface } from '@deepseek-ai/dsh-session'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { GoalId, NightRunId } from '@deepseek-ai/dsh-goal/types'
import GoalService, {
  GoalError,
  decodeGoalChange,
  decodeGoalNightChange,
  foldGoal,
} from '@deepseek-ai/dsh-goal'
import type { GoalChangeMeta, GoalNightChangeMeta, GoalRef, GoalSnapshotChangeMeta } from '@deepseek-ai/dsh-goal'
import {
  checkpointRowsOf, createDetachedSession, createLiveSession, createUnpublishedSession, MemorySessionDataService,
  unsupportedModel, createInboxStub,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'

/** A fresh Memory-backed provider owned by the calling test. */
async function memoryFixtureContext(): Promise<Context> {
  const fixtureCtx = new Context()
  onTestFinished(() => fixtureCtx.fiber.dispose())
  await fixtureCtx.plugin(MemorySessionDataService)
  return fixtureCtx
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
    'ordinary-user-message': { kind: 'ordinary-user-message' } & ContextFormed
  }
}

interface StubAgent {
  agent: Agent
  session: SessionInterface
}

const isolatedInboxCtx = new Context()
await isolatedInboxCtx.plugin(SessionStore)
await isolatedInboxCtx.plugin(PersistedSessionDataService)
await isolatedInboxCtx.plugin(SessionProjectionRegistry)
await isolatedInboxCtx.plugin(AgentRegistry)
const sessionStubs = new WeakMap<SessionInterface, StubAgent>()

/** Number the next balanced test-fixture turn. */
function nextTurn(session: SessionInterface): number {
  return session.snapshotEvents().reduce((max, event) => event.type === 'turn/start' ? Math.max(max, event.data.turn) : max, 0) + 1
}

/** Mirror the public Agent.inject contract for domain tests. */
function appendInjection(session: Session, input: UserMessage): void {
  stubAgentForSession(session).agent.inbox.append('next-step', input)
}

/** Build a registry-compatible agent around one concrete session. */
function stubAgentForSession(session: SessionInterface, suppliedCtx?: Context): StubAgent {
  const existing = sessionStubs.get(session)
  if (existing !== undefined) return existing
  const id = session.id
  const agentCtx = suppliedCtx ?? isolatedInboxCtx
  const inbox = createInboxStub()
  const agent: Agent = {
    id,
    options: {},
    session,
    model: unsupportedModel(),
    inbox,
    ctx: agentCtx,
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject(input) { this.inbox.append('next-step', input) },
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  const stub = {
    agent,
    session,
  }
  sessionStubs.set(session, stub)
  return stub
}

/** Build a registry-compatible agent around a fresh session. */
async function stubAgent(
  rawId: string,
  seed?: readonly import('@deepseek-ai/dsh-session').SessionEvent[],
  ctx?: Context,
): Promise<StubAgent> {
  const id = brandString<SessionId>(rawId)
  const fields = { id, ...(seed === undefined ? {} : { seed }) }
  let session: SessionInterface
  if (ctx === undefined) session = await createUnpublishedSession(await memoryFixtureContext(), fields)
  else session = await createLiveSession(ctx, fields)
  return stubAgentForSession(session, ctx)
}

async function harness(config: { defaultMaxGoalRounds?: number } = {}) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(GoalService, config)
  const stub = await stubAgent(`goal-test-${Math.random()}`, undefined, ctx)
  await ctx.agents.register(stub.agent)
  return { ctx, ...stub }
}

/** Append one admitted goal round as a balanced user-message turn. */
function appendRound(session: SessionInterface, ref: GoalRef, round: number): void {
  const source = { kind: 'goal', goalId: ref.id, revision: ref.revision, round } as const
  const turn = nextTurn(session)
  session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `round ${round}` }], source,
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('GoalService creation and replay', () => {
  it('does not activate without the required projection registry', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    expect(ctx.get('goals')).toBeUndefined()
  })

  it('applies the configured default and writes one durable goal change', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const { ctx, agent, session } = await harness({ defaultMaxGoalRounds: 17 })
    const seen: string[] = []
    ctx.on('goal/changed', ({ change }) => { seen.push(change.operation) })

    const goal = ctx.goals.create(agent, { objective: '  finish the feature  ' })

    expect(goal).toMatchObject({
      objective: 'finish the feature',
      phase: 'active',
      revision: 1,
      maxGoalRounds: 17,
      roundsStarted: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      activation: 'armed',
    })
    expect(goal.id).toMatch(/^goal-/)
    expect(seen).toEqual(['create'])
    expect(session.snapshotEvents().map(event => event.type)).toEqual(['goal/change'])
    const context = session.snapshotEvents()[0]
    expect(context?.type).toBe('goal/change')
    if (context?.type !== 'goal/change') throw new Error('expected durable goal change')
    const change = decodeGoalChange(context.data)
    if (change === undefined) throw new Error('expected decoded goal change')
    expect(change).toMatchObject({ operation: 'create', goal: { id: goal.id } })
    expect(agent.inbox.nextStep).toEqual([])
    expect(session.deriveMessages()).toEqual([])
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: goal.id }, roundsStarted: 0 })
    vi.useRealTimers()
  })

  it('uses 256 rounds by default and validates create input inside create', async () => {
    const { ctx, agent } = await harness()
    expect(() => ctx.goals.create(agent, { objective: '   ' })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_OBJECTIVE',
    }))
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 0 })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_MAX_ROUNDS',
    }))
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 1.5 })).toThrow(GoalError)
    expect(() => ctx.goals.create(agent, { objective: 'x', maxGoalRounds: 1.5 })).toThrow(HarnessError)
    expect(() => ctx.goals.create(agent, {
      objective: 'x', maxGoalRounds: Number.MAX_SAFE_INTEGER + 1,
    })).toThrow(GoalError)
    expect(ctx.goals.create(agent, { objective: 'x' }).maxGoalRounds).toBe(256)
  })

  it('also resolves the default when constructed directly without Cordis config normalization', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const stub = await stubAgent('goal-direct-construction')
    await ctx.agents.register(stub.agent)
    class DirectGoalService extends GoalService {
      initialize(): Promise<void> { return this[Service.init]() }
    }
    const goals = new DirectGoalService(ctx)
    await goals.initialize()
    expect(goals.create(stub.agent, { objective: 'direct' })).toMatchObject({
      objective: 'direct', maxGoalRounds: 256,
    })
  })

  it('declares no resource readers on goals/get, leaving its Session resource to the Agent lookup', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const goals = new GoalService(ctx)
    const marker = remoteMethods(goals).find(method => method.method === 'get')
    expect(marker).toMatchObject({ method: 'get' })
    expect(marker?.resources).toBeUndefined()
  })

  it('rejects invalid direct configuration', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await expect(ctx.plugin(GoalService, { defaultMaxGoalRounds: -1 })).rejects.toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_MAX_ROUNDS',
    }))
  })

  it('restores a seeded goal and rounds with activation disarmed', async () => {
    const first = await harness()
    const created = first.ctx.goals.create(first.agent, { objective: 'seed me', maxGoalRounds: 9 })
    appendRound(first.session, created, 1)
    appendRound(first.session, created, 2)

    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const resumed = await stubAgent('seeded-goal', first.session.snapshotEvents())
    await ctx.agents.register(resumed.agent)
    expect(ctx.goals.get(resumed.agent)).toMatchObject({
      id: created.id,
      roundsStarted: 2,
      activation: 'disarmed',
    })
  })

  it('inherits the completed-turn goal prefix through an ordinary seeded fork with child activation disarmed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const parent = stubAgentForSession(await createLiveSession(ctx, { id: brandString<SessionId>('goal-fork-parent') }), ctx)
    await ctx.agents.register(parent.agent)
    const goal = ctx.goals.create(parent.agent, { objective: 'inherit through fork', maxGoalRounds: 5 })
    appendRound(parent.session, goal, 1)

    const parentEvents = parent.session.snapshotEvents()
    const cut = parentEvents.at(-1)!.seq
    const fork = await createLiveSession(ctx, {
      id: brandString<SessionId>('goal-seeded-fork-child'),
      seed: buildForkSeed(parentEvents, cut),
      inheritedEventCount: SessionLogOffset(cut + 1),
      meta: { isSeeded: true },
    })
    const child = stubAgentForSession(fork, ctx)
    await ctx.agents.register(child.agent)
    expect(ctx.goals.get(child.agent)).toMatchObject({
      id: goal.id,
      objective: goal.objective,
      roundsStarted: 1,
      activation: 'disarmed',
    })
    expect(child.session.header.parentSession).toBeUndefined()
    expect(child.session.header.isSeeded).toBe(true)
    expect(child.session.inheritedEventCount).toBe(parent.session.seq)
  })

  it('disarms live activation on every session-start edge', async () => {
    const { ctx, agent, session } = await harness()
    const activations: Array<{ activation: string | undefined; id: string | undefined; revision: number | undefined }> = []
    ctx.on('goal/activation-changed', ({ goal }) => {
      activations.push({ activation: goal?.activation, id: goal?.id, revision: goal?.revision })
    })
    let goal = ctx.goals.create(agent, { objective: 'stay stopped after resume' })
    expect(goal.activation).toBe('armed')
    await agentEvents(ctx, agent).serial('agent/created', { source: 'resume' })
    expect(ctx.goals.get(agent)?.activation).toBe('disarmed')
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', activation: 'armed', revision: 2 })
    expect(activations.map(entry => entry.activation)).toEqual(['armed', 'disarmed', 'armed'])
    expect(activations.map(entry => entry.id)).toEqual([goal.id, goal.id, goal.id])
    expect(activations.map(entry => entry.revision)).toEqual([1, 1, 2])
    expect(() => foldGoal(session.snapshotEvents())).not.toThrow()
  })

  it('lets a lifecycle owner disarm without writing a durable revision', async () => {
    const { ctx, agent, session } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'survive driver reload' })
    const before = session.snapshotEvents().length
    expect(ctx.goals.disarm(agent)).toMatchObject({
      id: goal.id,
      revision: goal.revision,
      phase: 'active',
      activation: 'disarmed',
    })
    expect(session.snapshotEvents()).toHaveLength(before)
    expect(ctx.goals.resume(agent, goal)).toMatchObject({ revision: 2, activation: 'armed' })
  })

  it('removes the service and projection with the providing fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const fiber = await ctx.plugin(GoalService)
    const first = ctx.goals
    const stub = stubAgentForSession(await createDetachedSession(ctx, { id: brandString<SessionId>('goal-hmr') }))
    await ctx.agents.register(stub.agent)
    const goal = ctx.goals.create(stub.agent, { objective: 'survive service reload' })
    const row = checkpointRowsOf(ctx, stub.session).goal

    await fiber.dispose()
    expect(ctx.get('goals')).toBeUndefined()
    stub.session.append('turn/start', { turn: 1 })
    // The released unit keeps its last row and folds no event after the unload.
    expect(checkpointRowsOf(ctx, stub.session)).toHaveProperty('goal', row)
    expect(checkpointRowsOf(ctx, await createDetachedSession(ctx, { id: brandString<SessionId>('goal-after-unload') }))).not.toHaveProperty('goal')
    expect(() => first.get(stub.agent)).toThrow('cannot get required service "agents" in inactive context')

    await ctx.plugin(GoalService)
    expect(ctx.goals).not.toBe(first)
    expect(ctx.goals.get(stub.agent)).toMatchObject({ id: goal.id, activation: 'disarmed' })
  })

  it('requires the exact live registry instance for reads and mutations', async () => {
    const { ctx, agent } = await harness()
    // A same-id agent backed by a different session object — the live-instance
    // check must reject it even though the ids match.
    const impostor = { ...agent, session: await createUnpublishedSession(await memoryFixtureContext(), { id: agent.id }) } as Agent
    expect(() => ctx.goals.get(impostor)).toThrow(expect.objectContaining({ code: 'GOAL_AGENT_NOT_LIVE' }))
    expect(() => ctx.goals.create(impostor, { objective: 'no' })).toThrow(expect.objectContaining({
      code: 'GOAL_AGENT_NOT_LIVE',
    }))
  })

})

describe('GoalService mutations', () => {
  it('adapts Remote creation and reuses business methods for later mutations', async () => {
    const { ctx, agent } = await harness()
    const created = ctx.goals.remoteExportCreate(agent, { objective: 'remote lifecycle' })
    const edited = ctx.goals.edit(agent, created.ref, { objective: 'edited remotely' })
    const paused = ctx.goals.pause(agent, edited)
    const resumed = ctx.goals.resume(agent, paused)
    const completed = ctx.goals.complete(agent, resumed)
    const cleared = ctx.goals.clear(agent, completed)

    expect(edited).toMatchObject({ objective: 'edited remotely', revision: 2 })
    expect(paused).toMatchObject({ phase: 'paused', revision: 3 })
    expect(resumed).toMatchObject({ phase: 'active', revision: 4 })
    expect(completed).toMatchObject({ phase: 'complete', revision: 5 })
    expect(cleared).toEqual({ id: created.ref.id, revision: 6 })
  })

  it('edits with compare-and-set revisions and rejects empty edits', async () => {
    const { ctx, agent } = await harness()
    const created = ctx.goals.create(agent, { objective: 'old', maxGoalRounds: 4 })
    expect(() => ctx.goals.edit(agent, created, {})).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_EDIT' }))
    const objective = ctx.goals.edit(agent, created, { objective: ' new ' })
    expect(objective).toMatchObject({ objective: 'new', maxGoalRounds: 4, revision: 2, activation: 'armed' })
    expect(() => ctx.goals.edit(agent, created, { maxGoalRounds: 8 })).toThrow(expect.objectContaining({
      code: 'GOAL_STALE_REVISION',
    }))
    const cap = ctx.goals.edit(agent, objective, { maxGoalRounds: 8 })
    expect(cap).toMatchObject({ objective: 'new', maxGoalRounds: 8, revision: 3 })
    expect(() => ctx.goals.edit(agent, cap, { objective: ' ' })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_OBJECTIVE',
    }))
  })

  it('supports pause, resume, block, and completion transitions', async () => {
    const { ctx, agent } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'lifecycle' })
    goal = ctx.goals.pause(agent, goal)
    expect(goal).toMatchObject({ phase: 'paused', activation: 'disarmed', revision: 2 })
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', activation: 'armed', revision: 3 })
    goal = ctx.goals.block(agent, goal, { code: 'needs-input', message: 'A choice is required.' })
    expect(goal).toMatchObject({
      phase: 'blocked',
      blockedReason: { code: 'needs-input', message: 'A choice is required.' },
      activation: 'disarmed',
    })
    goal = ctx.goals.resume(agent, goal)
    goal = ctx.goals.pause(agent, goal)
    goal = ctx.goals.complete(agent, goal)
    expect(goal).toMatchObject({ phase: 'complete', activation: 'disarmed' })
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
  })

  it('allows completion from every stopped phase and replacement only after completion', async () => {
    const phases = ['paused', 'blocked'] as const
    for (const phase of phases) {
      const { ctx, agent } = await harness()
      let goal = ctx.goals.create(agent, { objective: phase })
      goal = phase === 'paused'
        ? ctx.goals.pause(agent, goal)
        : ctx.goals.block(agent, goal, { code: 'test-blocker', message: 'Blocked for the test.' })
      const complete = ctx.goals.complete(agent, goal)
      const replacement = ctx.goals.create(agent, { objective: `after ${phase}` })
      expect(complete.phase).toBe('complete')
      expect(replacement.id).not.toBe(complete.id)
      expect(replacement.revision).toBe(1)
    }
  })

  it('rejects replacement and invalid phase transitions while a resumable goal exists', async () => {
    const { ctx, agent } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'still active' })
    expect(() => ctx.goals.create(agent, { objective: 'replacement' })).toThrow(expect.objectContaining({
      code: 'GOAL_ALREADY_EXISTS',
    }))
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    const paused = ctx.goals.pause(agent, goal)
    expect(() => ctx.goals.pause(agent, paused)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    expect(() => ctx.goals.block(agent, paused, {
      code: 'test-blocker', message: 'Blocked for the test.',
    })).toThrow(expect.objectContaining({
      code: 'GOAL_INVALID_TRANSITION',
    }))
  })

  it('records canonical blocker reasons and enforces the round cap on resume', async () => {
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'bounded', maxGoalRounds: 2 })
    for (const reason of [null, [], { code: 1, message: 'invalid code' }, { code: 'round-limit', message: 1 }]) {
      expect(() => ctx.goals.block(agent, goal, reason as never)).toThrow(expect.objectContaining({
        code: 'GOAL_INVALID_BLOCK_REASON',
      }))
    }
    expect(() => ctx.goals.block(agent, goal, {
      code: 'Not Canonical', message: 'invalid code',
    })).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_BLOCK_REASON' }))
    expect(() => ctx.goals.block(agent, goal, {
      code: 'round-limit', message: '   ',
    })).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_BLOCK_REASON' }))
    appendRound(session, goal, 1)
    expect(ctx.goals.get(agent)?.roundsStarted).toBe(1)
    appendRound(session, goal, 2)
    goal = ctx.goals.block(agent, goal, { code: 'round-limit', message: '  Goal round limit reached.  ' })
    expect(goal).toMatchObject({
      phase: 'blocked',
      blockedReason: { code: 'round-limit', message: 'Goal round limit reached.' },
      roundsStarted: 2,
      activation: 'disarmed',
    })
    expect(() => ctx.goals.resume(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    goal = ctx.goals.edit(agent, goal, { maxGoalRounds: 3 })
    expect(goal.blockedReason).toEqual({ code: 'round-limit', message: 'Goal round limit reached.' })
    goal = ctx.goals.resume(agent, goal)
    expect(goal).toMatchObject({ phase: 'active', maxGoalRounds: 3, activation: 'armed' })
    expect(goal.blockedReason).toBeUndefined()
    appendRound(session, goal, 3)
    goal = ctx.goals.block(agent, goal, { code: 'round-limit', message: 'Goal round limit reached.' })
    expect(ctx.goals.complete(agent, goal).phase).toBe('complete')
  })

  it('clears through a revisioned tombstone and permits a fresh goal', async () => {
    const { ctx, agent, session } = await harness()
    const goal = ctx.goals.create(agent, { objective: 'temporary' })
    const tombstone = ctx.goals.clear(agent, goal)
    expect(tombstone).toEqual({ id: goal.id, revision: 2 })
    expect(ctx.goals.get(agent)).toBeUndefined()
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0, lastRef: tombstone })
    expect(() => ctx.goals.clear(agent, goal)).toThrow(expect.objectContaining({ code: 'GOAL_NOT_FOUND' }))
    const next = ctx.goals.create(agent, { objective: 'fresh' })
    expect(next.id).not.toBe(goal.id)
  })

  it('keeps per-goal mutation timestamps monotonic when the wall clock moves backward', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100)
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'monotonic time' })
    vi.setSystemTime(90)
    goal = ctx.goals.pause(agent, goal)
    expect(goal.updatedAt).toBe(100)
    vi.setSystemTime(80)
    ctx.goals.clear(agent, goal)
    const clear = session.snapshotEvents()
      .filter(event => event.type === 'goal/change')
      .map(event => event.type === 'goal/change' ? decodeGoalChange(event.data) : undefined)
      .at(-1)
    expect(clear).toMatchObject({ operation: 'clear', clearedAt: 100 })
    expect(() => foldGoal(session.snapshotEvents())).not.toThrow()
    vi.useRealTimers()
  })

  it('contains goal notification failures and preserves later listeners', async () => {
    const { ctx, agent } = await harness()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const seen: string[] = []
    ctx.on('goal/changed', () => { throw new Error('broken observer') })
    ctx.on('goal/changed', ({ change }) => { seen.push(change.operation) })
    expect(ctx.goals.create(agent, { objective: 'notify' }).phase).toBe('active')
    expect(seen).toEqual(['create'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('broken observer'))
  })

  it('commits consecutive revisions through durable goal events', async () => {
    const { ctx, agent, session } = await harness()
    let goal = ctx.goals.create(agent, { objective: 'deferred', maxGoalRounds: 5 })
    goal = ctx.goals.edit(agent, goal, { objective: 'deferred edit' })
    goal = ctx.goals.pause(agent, goal)
    expect(goal).toMatchObject({ revision: 3, phase: 'paused', activation: 'disarmed' })
    expect(session.snapshotEvents().map(event => event.type)).toEqual([
      'goal/change', 'goal/change', 'goal/change',
    ])
    expect(ctx.goals.get(agent)).toMatchObject({ revision: 3, phase: 'paused' })
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { revision: 3, phase: 'paused' } })
  })

  it('publishes a mutation consistently to a reentrant session observer', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const stub = stubAgentForSession(await createLiveSession(ctx, { id: brandString<SessionId>('goal-reentrant-observer') }), ctx)
    await ctx.agents.register(stub.agent)
    let observed: ReturnType<GoalService['get']>
    ctx.on('session/event', (session, event) => {
      if (session === stub.session && event.type === 'goal/change') observed = ctx.goals.get(stub.agent)
    })

    const created = ctx.goals.create(stub.agent, { objective: 'publish once' })

    expect(observed).toEqual(created)
    expect(ctx.goals.get(stub.agent)).toEqual(created)
    expect(foldGoal(stub.session.snapshotEvents())).toMatchObject({ goal: { id: created.id, revision: 1 } })
  })

  it('does not delegate goal persistence to agent injection', async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(GoalService)
    const stub = await stubAgent('goal-independent-injection')
    stub.agent.inject = () => { throw new Error('injection must not be called') }
    await ctx.agents.register(stub.agent)

    expect(ctx.goals.create(stub.agent, { objective: 'persist directly' })).toMatchObject({
      objective: 'persist directly',
      revision: 1,
    })
    expect(stub.agent.inbox.nextStep).toEqual([])
    expect(stub.session.snapshotEvents().map(event => event.type)).toEqual(['goal/change'])
  })

  it('observes an external goal change and disarms local activation', async () => {
    const { ctx, agent, session } = await harness()
    const created = ctx.goals.create(agent, { objective: 'before external edit', maxGoalRounds: 4 })
    expect(created.activation).toBe('armed')
    const change: GoalSnapshotChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'edit',
      goal: {
        id: created.id,
        revision: created.revision + 1,
        objective: 'observe external append',
        phase: 'active',
        maxGoalRounds: 4,
      },
      roundsStarted: created.roundsStarted,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    }
    session.append('goal/change', change)

    expect(ctx.goals.get(agent)).toMatchObject({
      id: change.goal.id,
      objective: change.goal.objective,
      activation: 'disarmed',
    })
  })

})

describe('goal replay validation', () => {
  function snapshotChange(overrides: Partial<GoalSnapshotChangeMeta> = {}): GoalSnapshotChangeMeta {
    return {
      kind: 'goal/change',
      version: 1,
      operation: 'create',
      goal: {
        id: brandString<GoalId>('goal-validation'),
        revision: 1,
        objective: 'validate',
        phase: 'active',
        maxGoalRounds: 2,
      },
      roundsStarted: 0,
      createdAt: 10,
      updatedAt: 10,
      ...overrides,
    }
  }

  function appendChange(session: Session, change: GoalChangeMeta): void {
    session.append('goal/change', change)
  }

  async function oneChange(change: GoalChangeMeta) {
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>(`validation-${Math.random()}`) })
    appendChange(session, change)
    return session.snapshotEvents()
  }

  function mutation(
    current: GoalSnapshotChangeMeta,
    operation: Exclude<GoalSnapshotChangeMeta['operation'], 'create'>,
    phase: GoalSnapshotChangeMeta['goal']['phase'],
    overrides: Partial<GoalSnapshotChangeMeta> = {},
  ): GoalSnapshotChangeMeta {
    return {
      ...current,
      operation,
      goal: {
        id: current.goal.id,
        revision: current.goal.revision + 1,
        objective: current.goal.objective,
        phase,
        ...phase === 'blocked'
          ? { blockedReason: { code: 'test-blocker', message: 'Blocked for replay validation.' } }
          : {},
        maxGoalRounds: current.goal.maxGoalRounds,
      },
      updatedAt: current.updatedAt + 1,
      ...overrides,
    }
  }

  it('keeps durable goal state independent from inbox changes', async () => {
    const change = snapshotChange()
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('inbox-independent-change') })
    appendChange(session, change)
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: change.goal.id, revision: 1 } })
    const message = createUserMessage({
      content: [{ type: 'text', text: 'unrelated pending context' }],
      source: { kind: 'test' },
    })
    const inbox = stubAgentForSession(session).agent.inbox
    inbox.append('next-step', message)
    expect(inbox.remove(message.id)).toBe(true)
    expect(foldGoal(session.snapshotEvents())).toMatchObject({ goal: { id: change.goal.id, revision: 1 } })
  })

  async function foldPair(first: GoalSnapshotChangeMeta, second: GoalChangeMeta): Promise<ReturnType<typeof foldGoal>> {
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>(`validation-pair-${Math.random()}`) })
    appendChange(session, first)
    appendChange(session, second)
    return foldGoal(session.snapshotEvents())
  }

  it('ignores unrelated metadata and non-goal round sources', async () => {
    expect(decodeGoalChange(undefined)).toBeUndefined()
    expect(decodeGoalChange({ kind: 'other' })).toBeUndefined()
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('unrelated') })
    appendInjection(session, createUserMessage({
      content: [{ type: 'text', text: 'other' }],
      source: { kind: 'test' },
    }))
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0 })
    const source = { kind: 'ordinary-user-message' } as const
    const turn = nextTurn(session)
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'ordinary' }], source,
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    expect(foldGoal(session.snapshotEvents())).toEqual({ roundsStarted: 0 })
  })

  it('rejects rounds attributed to another goal', async () => {
    const change = snapshotChange()
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('other-goal-round'), seed: await oneChange(change) })
    appendRound(session, { id: brandString<GoalId>('goal-other'), revision: 1 }, 1)
    expect(() => foldGoal(session.snapshotEvents())).toThrow('not the next admitted round')
  })

  it('rejects unsupported versions, operations, and extra top-level fields', () => {
    expect(() => decodeGoalChange({ ...snapshotChange(), version: 2 })).toThrow('unsupported goal change version')
    expect(() => decodeGoalChange({ ...snapshotChange(), operation: 'explode' })).toThrow('operation is invalid')
    expect(() => decodeGoalChange({ ...snapshotChange(), extra: true })).toThrow('snapshot change must have exactly')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'x', revision: 2 }, clearedAt: 1, extra: true,
    })).toThrow('clear change must have exactly')
  })

  it('rejects invalid create and missing-current mutation sequences', async () => {
    const base = snapshotChange()
    const invalidCreates: GoalSnapshotChangeMeta[] = [
      { ...base, goal: { ...base.goal, revision: 2 } },
      { ...base, goal: { ...base.goal, phase: 'paused' } },
      { ...base, roundsStarted: 1 },
    ]
    for (const change of invalidCreates) {
      const events = await oneChange(change)
      expect(() => foldGoal(events)).toThrow('goal create requires')
    }

    const edit = mutation(base, 'edit', 'active')
    const edited = await oneChange(edit)
    expect(() => foldGoal(edited)).toThrow('requires a current goal')
    const clear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 12,
    }
    const cleared = await oneChange(clear)
    expect(() => foldGoal(cleared)).toThrow('clear requires a current goal')

    const secondCreate = snapshotChange({
      goal: { ...base.goal, id: brandString<GoalId>('goal-second') },
      createdAt: 20,
      updatedAt: 20,
    })
    await expect(foldPair(base, secondCreate)).rejects.toThrow('goal create requires')
  })

  it('rejects stale identity, counters, timestamps, and definition changes', async () => {
    const base = snapshotChange()
    const invalid: GoalSnapshotChangeMeta[] = [
      mutation(base, 'edit', 'active', { goal: { ...base.goal, id: brandString<GoalId>('goal-wrong'), revision: 2 } }),
      mutation(base, 'edit', 'active', { goal: { ...base.goal, revision: 3 } }),
      mutation(base, 'edit', 'active', { createdAt: 11 }),
      mutation(base, 'edit', 'active', { updatedAt: 9 }),
      mutation(base, 'edit', 'active', { roundsStarted: 1 }),
      mutation(base, 'pause', 'paused', {
        goal: { ...base.goal, revision: 2, phase: 'paused', objective: 'changed illegally' },
      }),
      mutation(base, 'pause', 'paused', {
        goal: { ...base.goal, revision: 2, phase: 'paused', maxGoalRounds: 3 },
      }),
    ]
    for (const change of invalid) await expect(foldPair(base, change)).rejects.toThrow()
  })

  it('rejects invalid replayed lifecycle phase transitions', async () => {
    const base = snapshotChange()
    const invalid: GoalSnapshotChangeMeta[] = [
      mutation(base, 'edit', 'paused'),
      mutation(base, 'pause', 'active'),
      mutation(base, 'resume', 'paused'),
      mutation(base, 'complete', 'active'),
      mutation(base, 'block', 'active'),
    ]
    for (const change of invalid) await expect(foldPair(base, change)).rejects.toThrow()

    const paused = mutation(base, 'pause', 'paused')
    const exhausted = mutation(paused, 'resume', 'active', {
      roundsStarted: 2,
      goal: { ...paused.goal, revision: 3, phase: 'active', maxGoalRounds: 2 },
    })
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('exhausted-resume') })
    appendChange(session, base)
    appendRound(session, base.goal, 1)
    appendRound(session, base.goal, 2)
    appendChange(session, { ...paused, roundsStarted: 2 })
    appendChange(session, exhausted)
    expect(() => foldGoal(session.snapshotEvents())).toThrow('exhausted round budget')
  })

  it('rejects invalid clear continuity and goal id reuse', async () => {
    const base = snapshotChange()
    const staleClear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 3 }, clearedAt: 11,
    }
    await expect(foldPair(base, staleClear)).rejects.toThrow('advance the current goal')
    const earlyClear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 9,
    }
    await expect(foldPair(base, earlyClear)).rejects.toThrow('timestamp cannot precede')

    const complete = mutation(base, 'complete', 'complete')
    const sameCurrentId = snapshotChange({
      goal: { ...base.goal, revision: 1 },
      createdAt: 20,
      updatedAt: 20,
    })
    const completedSession = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('reuse-complete') })
    appendChange(completedSession, base)
    appendChange(completedSession, complete)
    appendChange(completedSession, sameCurrentId)
    expect(() => foldGoal(completedSession.snapshotEvents())).toThrow('fresh active revision-one')

    const second = snapshotChange({
      goal: { ...base.goal, id: brandString<GoalId>('goal-second') },
      createdAt: 20,
      updatedAt: 20,
    })
    const secondComplete = mutation(second, 'complete', 'complete')
    const nonAdjacentReuse = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('reuse-non-adjacent') })
    appendChange(nonAdjacentReuse, base)
    appendChange(nonAdjacentReuse, complete)
    appendChange(nonAdjacentReuse, second)
    appendChange(nonAdjacentReuse, secondComplete)
    appendChange(nonAdjacentReuse, { ...sameCurrentId, createdAt: 30, updatedAt: 30 })
    expect(() => foldGoal(nonAdjacentReuse.snapshotEvents())).toThrow('fresh active revision-one')

    const clear: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: base.goal.id, revision: 2 }, clearedAt: 11,
    }
    const clearedSession = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('reuse-clear') })
    appendChange(clearedSession, base)
    appendChange(clearedSession, clear)
    appendChange(clearedSession, sameCurrentId)
    expect(() => foldGoal(clearedSession.snapshotEvents())).toThrow('fresh active revision-one')
  })

  it('rejects non-positive goal round sources', async () => {
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('goal-source-without-meta') })
    const source = { kind: 'goal', goalId: brandString<GoalId>('goal-missing-meta'), revision: 1, round: 0 } as const
    const turn = nextTurn(session)
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'missing' }], source,
    }), { surfaceOp: 'append' })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
    expect(() => foldGoal(session.snapshotEvents())).toThrow('goal message source is invalid')
  })

  it('rejects malformed snapshots, refs, counters, and timestamps', () => {
    const base = snapshotChange()
    const badSnapshots: unknown[] = [
      null,
      { ...base.goal, extra: true },
      { ...base.goal, id: '' },
      { ...base.goal, objective: ' ' },
      { ...base.goal, objective: ' padded ' },
      { ...base.goal, phase: 'unknown' },
      { ...base.goal, blockedReason: { code: 'unexpected', message: 'Only blocked goals have reasons.' } },
      { ...base.goal, phase: 'blocked' },
      { ...base.goal, phase: 'blocked', blockedReason: null },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'test-blocker', message: 'Valid.', extra: true } },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'NOT_CANONICAL', message: 'Bad code.' } },
      { ...base.goal, phase: 'blocked', blockedReason: { code: 'test-blocker', message: ' padded ' } },
      { ...base.goal, revision: 0 },
      { ...base.goal, maxGoalRounds: -1 },
    ]
    for (const goal of badSnapshots) expect(() => decodeGoalChange({ ...base, goal })).toThrow()
    expect(() => decodeGoalChange({ ...base, roundsStarted: -1 })).toThrow('roundsStarted')
    expect(() => decodeGoalChange({ ...base, createdAt: -1 })).toThrow('createdAt')
    expect(() => decodeGoalChange({ ...base, updatedAt: 9 })).toThrow('cannot precede')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: null, clearedAt: 1,
    })).toThrow('tombstone')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: '', revision: 1 }, clearedAt: 1,
    })).toThrow('non-empty')
    expect(() => decodeGoalChange({
      kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'x', revision: 0 }, clearedAt: 1,
    })).toThrow('positive safe integer')
  })

  it('folds a clear tombstone after a snapshot', async () => {
    const change = snapshotChange()
    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('fold-clear'), seed: await oneChange(change) })
    const clear: GoalChangeMeta = {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: change.goal.id, revision: 2 },
      clearedAt: 20,
    }
    appendChange(session, clear)
    expect(foldGoal(session.snapshotEvents())).toEqual({
      roundsStarted: 0,
      lastRef: { id: change.goal.id, revision: 2 },
    })
  })
})


describe('goal night mode', () => {
  const T = 1_700_000_000_000

  /** Build the exact compare-and-set ref for one view. */
  function refOf(goal: { id: GoalRef['id']; revision: number }): GoalRef {
    return { id: goal.id, revision: goal.revision }
  }

  it('declares night limits with the goal and restores them from the log fold', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent, session } = await harness()
      const goal = ctx.goals.create(agent, {
        objective: 'run overnight',
        maxGoalRounds: 5,
        night: { deadlineAt: T + 3_600_000, wrapUpReserveMs: 600_000, maxTokens: 1000 },
      })
      expect(goal.night?.nightId).toMatch(/^night-/)
      expect(goal.night).toMatchObject({
        policy: { deadlineAt: T + 3_600_000, wrapUpReserveMs: 600_000, maxTokens: 1000 },
        declaredAt: T,
        skips: [],
        tokensUsed: 0,
      })
      expect(session.snapshotEvents().map(event => event.type)).toEqual(['goal/change', 'goal/night'])
      const declareEvent = session.snapshotEvents()[1]
      expect(declareEvent?.type).toBe('goal/night')
      if (declareEvent?.type !== 'goal/night') throw new Error('expected night declaration')
      const decoded = decodeGoalNightChange(declareEvent.data)
      expect(decoded).toMatchObject({
        operation: 'declare',
        nightId: goal.night?.nightId,
        goal: { id: goal.id, revision: 1 },
      })
      const folded = foldGoal(session.snapshotEvents())
      expect(folded.night).toMatchObject({ nightId: goal.night?.nightId, tokensUsed: 0 })
      expect(folded.night?.policy).toEqual({ deadlineAt: T + 3_600_000, wrapUpReserveMs: 600_000, maxTokens: 1000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects invalid night policies before creating or changing a goal', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent } = await harness()
      const badPolicies = [
        { deadlineAt: T, wrapUpReserveMs: 1 },
        { deadlineAt: T + 1000, wrapUpReserveMs: 1000 },
        { deadlineAt: T + 1000, wrapUpReserveMs: 0 },
        { deadlineAt: T + 1000, wrapUpReserveMs: 500, maxTokens: 0 },
        { deadlineAt: T + 1000, wrapUpReserveMs: 500, extra: true },
      ]
      for (const night of badPolicies) {
        expect(() => ctx.goals.create(agent, { objective: 'bad', night }))
          .toThrow(expect.objectContaining({ code: 'GOAL_INVALID_NIGHT_POLICY' }))
      }
      expect(ctx.goals.get(agent)).toBeUndefined()

      const created = ctx.goals.create(agent, { objective: 'valid', night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 } })
      expect(() => ctx.goals.declareNight(agent, refOf(created), { deadlineAt: T + 100, wrapUpReserveMs: 100 }))
        .toThrow(expect.objectContaining({ code: 'GOAL_INVALID_NIGHT_POLICY' }))
      const paused = ctx.goals.pause(agent, refOf(created))
      expect(() => ctx.goals.declareNight(agent, refOf(paused), { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 }))
        .toThrow(expect.objectContaining({ code: 'GOAL_INVALID_TRANSITION' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('records skipped decisions and high-risk actions against the exact open night run', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent } = await harness()
      const created = ctx.goals.create(agent, {
        objective: 'skip safely',
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const nightId = created.night?.nightId
      if (nightId === undefined) throw new Error('expected night run')
      ctx.goals.recordNightSkip(agent, refOf(created), {
        nightId, kind: 'decision', subject: 'Which branch?', reason: 'Night mode skips user decisions automatically.',
      })
      ctx.goals.recordNightSkip(agent, refOf(created), {
        nightId, kind: 'high-risk', subject: 'bash', reason: 'Approval outcome "rejected"',
      })
      expect(ctx.goals.get(agent)?.night?.skips).toEqual([
        { at: T, kind: 'decision', subject: 'Which branch?', reason: 'Night mode skips user decisions automatically.' },
        { at: T, kind: 'high-risk', subject: 'bash', reason: 'Approval outcome "rejected"' },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('counts provider-reported assistant tokens while the night run is open', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent, session } = await harness()
      ctx.goals.create(agent, {
        objective: 'count tokens',
        maxGoalRounds: 4,
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000, maxTokens: 100 },
      })
      const turn = nextTurn(session)
      session.append('turn/start', { turn })
      session.append('assistant/message', {
        turn,
        step: 1,
        stream: [],
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 },
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: 'progress' }],
          source: { kind: 'model', provider: 'mock', model: 'mock' },
        }),
      }, { surfaceOp: 'append' })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
      expect(ctx.goals.get(agent)?.night?.tokensUsed).toBe(18)
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes a fixed-format morning handoff, pauses the goal, and rejects later writes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent, session } = await harness()
      const created = ctx.goals.create(agent, {
        objective: 'hand off',
        maxGoalRounds: 3,
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const nightId = created.night?.nightId
      if (nightId === undefined) throw new Error('expected night run')
      ctx.goals.recordNightSkip(agent, refOf(created), {
        nightId, kind: 'decision', subject: 'Confirm?', reason: 'night skip',
      })
      const ended = ctx.goals.endNight(agent, refOf(created), {
        nightId,
        reason: 'deadline',
        handoff: { completed: ['finished A'], unfinished: ['B left'], risks: ['unstable C'] },
      })
      expect(ended.phase).toBe('paused')
      expect(ended.revision).toBe(created.revision + 1)
      expect(ended.activation).toBe('disarmed')
      expect(ended.night?.handoff).toMatchObject({
        completed: ['finished A'],
        unfinished: ['B left'],
        risks: ['unstable C', '1 action(s) were skipped automatically during the night run; see the durable skip records.'],
        reason: 'deadline',
        roundsStarted: 0,
        tokensUsed: 0,
        goalRevision: created.revision,
      })
      expect(ended.night?.handoff?.resumePosition).toContain(`goal ${created.id} revision ${created.revision + 1}`)
      expect(ended.night?.handoff?.resumePosition).toContain(`session ${agent.session.id}`)
      const tail = session.snapshotEvents().slice(-2)
      expect(tail.map(event => event.type)).toEqual(['goal/night', 'goal/change'])
      const handoffEvent = tail[0]
      if (handoffEvent?.type !== 'goal/night') throw new Error('expected handoff event')
      expect(decodeGoalNightChange(handoffEvent.data)).toMatchObject({
        operation: 'handoff',
        reason: 'deadline',
        handoff: { resumePosition: ended.night?.handoff?.resumePosition },
      })
      // Late write-back from the goal round that ran before the stop is stale.
      expect(() => ctx.goals.endNight(agent, refOf(created), { nightId, reason: 'deadline' }))
        .toThrow(expect.objectContaining({ code: 'GOAL_STALE_REVISION' }))
      expect(() => {
        ctx.goals.recordNightSkip(agent, refOf(created), {
          nightId, kind: 'decision', subject: 'late', reason: 'late',
        })
      }).toThrow(expect.objectContaining({ code: 'GOAL_STALE_REVISION' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('generates a fallback handoff when no model content was submitted', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent } = await harness()
      const created = ctx.goals.create(agent, {
        objective: 'fallback handoff',
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const nightId = created.night?.nightId
      if (nightId === undefined) throw new Error('expected night run')
      const ended = ctx.goals.endNight(agent, refOf(created), { nightId, reason: 'token-limit' })
      const handoff = ended.night?.handoff
      expect(handoff?.completed.length).toBeGreaterThan(0)
      expect(handoff?.unfinished).toEqual(['Objective remains unfinished: fallback handoff'])
      expect(handoff?.risks).toEqual(['Night run stopped with reason "token-limit" without a model-submitted handoff.'])
      expect(handoff?.reason).toBe('token-limit')
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects stale run ids, stale revisions, and disarmed writes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent } = await harness()
      const created = ctx.goals.create(agent, {
        objective: 'fence writes',
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const firstNight = created.night?.nightId
      if (firstNight === undefined) throw new Error('expected night run')
      const edited = ctx.goals.edit(agent, refOf(created), { objective: 'fence writes harder' })
      expect(() => {
        ctx.goals.recordNightSkip(agent, refOf(created), {
          nightId: firstNight, kind: 'decision', subject: 'old ref', reason: 'old ref',
        })
      }).toThrow(expect.objectContaining({ code: 'GOAL_STALE_REVISION' }))
      expect(() => ctx.goals.endNight(agent, refOf(created), { nightId: firstNight, reason: 'handoff' }))
        .toThrow(expect.objectContaining({ code: 'GOAL_STALE_REVISION' }))

      const redeclared = ctx.goals.declareNight(agent, refOf(edited), {
        deadlineAt: T + 120_000, wrapUpReserveMs: 20_000,
      })
      if (redeclared.night === undefined) throw new Error('expected redeclared night run')
      const redeclaredNightId = redeclared.night.nightId
      expect(redeclaredNightId).not.toBe(firstNight)
      expect(() => {
        ctx.goals.recordNightSkip(agent, refOf(redeclared), {
          nightId: firstNight, kind: 'decision', subject: 'old run', reason: 'old run',
        })
      }).toThrow(expect.objectContaining({ code: 'GOAL_NIGHT_STALE' }))

      ctx.goals.disarm(agent)
      expect(() => {
        ctx.goals.recordNightSkip(agent, refOf(redeclared), {
          nightId: redeclaredNightId, kind: 'decision', subject: 'disarmed', reason: 'disarmed',
        })
      }).toThrow(expect.objectContaining({ code: 'GOAL_NIGHT_STALE' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops night state on clear and accepts a fresh declaration after resume', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(T)
    try {
      const { ctx, agent } = await harness()
      const created = ctx.goals.create(agent, {
        objective: 'clear night',
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const nightId = created.night?.nightId
      if (nightId === undefined) throw new Error('expected night run')
      ctx.goals.clear(agent, refOf(created))
      expect(ctx.goals.get(agent)).toBeUndefined()

      const second = ctx.goals.create(agent, {
        objective: 'resume after handoff',
        maxGoalRounds: 3,
        night: { deadlineAt: T + 60_000, wrapUpReserveMs: 10_000 },
      })
      const secondNight = second.night?.nightId
      if (secondNight === undefined) throw new Error('expected second night run')
      const ended = ctx.goals.endNight(agent, refOf(second), { nightId: secondNight, reason: 'handoff' })
      const resumed = ctx.goals.resume(agent, refOf(ended))
      expect(resumed.phase).toBe('active')
      expect(resumed.activation).toBe('armed')
      expect(resumed.night?.handoff?.reason).toBe('handoff')
      expect(() => ctx.goals.endNight(agent, refOf(resumed), { nightId: secondNight, reason: 'handoff' }))
        .toThrow(expect.objectContaining({ code: 'GOAL_NIGHT_STALE' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('rejects malformed night records and illegal night transitions during replay', async () => {
    const base: GoalNightChangeMeta = {
      kind: 'goal/night',
      version: 1,
      operation: 'declare',
      nightId: brandString<NightRunId>('night-1'),
      goal: { id: brandString<GoalId>('goal-x'), revision: 1 },
      policy: { deadlineAt: 1000, wrapUpReserveMs: 100 },
      declaredAt: 10,
    }
    expect(decodeGoalNightChange({ kind: 'other' })).toBeUndefined()
    expect(() => decodeGoalNightChange({ ...base, version: 2 })).toThrow('version')
    expect(() => decodeGoalNightChange({ ...base, operation: 'unknown' })).toThrow('operation')
    expect(() => decodeGoalNightChange({ ...base, policy: { deadlineAt: 1000, wrapUpReserveMs: 0 } })).toThrow('wrapUpReserveMs')
    expect(() => decodeGoalNightChange({ ...base, extra: true })).toThrow('exactly')
    expect(() => decodeGoalNightChange({
      ...base, operation: 'skip', skip: { kind: 'other', subject: 's', reason: 'r' }, at: 20,
    })).toThrow('kind')

    const session = await createUnpublishedSession(await memoryFixtureContext(), { id: brandString<SessionId>('night-fold') })
    const goal = {
      id: brandString<GoalId>('goal-x'), revision: 1, objective: 'fold', phase: 'active' as const, maxGoalRounds: 3,
    }
    const create: GoalChangeMeta = {
      kind: 'goal/change', version: 1, operation: 'create', goal, roundsStarted: 0, createdAt: 10, updatedAt: 10,
    }
    session.append('goal/change', create)
    session.append('goal/night', base)
    // A skip with a mismatched revision is rejected.
    session.append('goal/night', {
      kind: 'goal/night', version: 1, operation: 'skip',
      nightId: base.nightId, goal: { id: goal.id, revision: 2 },
      skip: { kind: 'decision', subject: 's', reason: 'r' }, at: 20,
    })
    expect(() => foldGoal(session.snapshotEvents())).toThrow('current goal revision')
  })
})
