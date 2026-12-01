import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createToolResultMessage, createUserMessage, type MessageId, type StreamChunk, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { emitAgentEvent, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobId, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { classifyJobCallback, jobCallbackProjectionDefinition } from '../src/callback-projection.ts'
import { ScriptedAdapter } from './scripted-adapter.ts'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))

function textChunks(value: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: value },
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function makeProducer(owner: SessionId, label = 'bg task') {
  let settle!: (outcome: JobOutcome) => void
  const spec: JobSpec = {
    kind: 'bash',
    label,
    owner,
    run: () => ({
      cancel() {
        settle({ status: 'killed' })
      },
      done: new Promise<JobOutcome>((resolve) => {
        settle = resolve
      }),
    }),
  }
  return { spec, settle: (outcome: JobOutcome) => { settle(outcome) } }
}

interface DurableTestAgentOptions {
  status?: 'idle' | 'running'
  origin?: Session['header']['origin']
  parentSession?: SessionId
  injectBehavior?: (msg: UserMessage, session: Session, nextStep: UserMessage[]) => void
  followupBehavior?: (msg: UserMessage, session: Session, nextTurn: UserMessage[]) => void
}

async function createDurableAgent(
  ctx: Context,
  sessionId: string,
  opts: DurableTestAgentOptions = {},
  existingSession?: Session,
) {
  const id = brandString<SessionId>(sessionId)
  const scopeFiber = ctx.plugin(() => {})
  const session = existingSession ?? ctx.sessions.create(id, {
    meta: {
      ...(opts.origin === undefined ? {} : { origin: opts.origin }),
      ...(opts.parentSession === undefined ? {} : { parentSession: opts.parentSession }),
    },
  })
  const nextStep: UserMessage[] = []
  const nextTurn: UserMessage[] = []
  const injectSpy = vi.fn()
  const followupSpy = vi.fn()
  const resumeSpy = vi.fn()

  const agent = {
    id,
    ctx: scopeFiber.ctx,
    status: opts.status ?? 'idle',
    session,
    inject(message: UserMessage) {
      injectSpy(message)
      if (opts.injectBehavior !== undefined) {
        opts.injectBehavior(message, session, nextStep)
        return
      }
      session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: nextStep.length,
        inserted: [message],
      })
      nextStep.push(message)
      emitAgentEvent(ctx, agent, 'agent/inbox/inserted', { message })
    },
    followup(message: UserMessage) {
      followupSpy(message)
      if (opts.followupBehavior !== undefined) {
        opts.followupBehavior(message, session, nextTurn)
        return
      }
      session.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: nextTurn.length,
        inserted: [message],
      })
      nextTurn.push(message)
      emitAgentEvent(ctx, agent, 'agent/inbox/inserted', { message })
    },
    send(message: UserMessage, target: 'next-turn' | 'next-step', _wakeup: boolean) {
      if (target === 'next-step') agent.inject(message)
      else agent.followup(message)
    },
    resumePending() {
      resumeSpy()
    },
    inbox: {
      nextStep,
      nextTurn,
      remove(messageId: MessageId): boolean {
        const turnIdx = nextTurn.findIndex(m => m.id === messageId)
        if (turnIdx !== -1) {
          session.append('agent/inbox/spliced', {
            target: 'next-turn',
            start: turnIdx,
            removedCount: 1,
            inserted: [],
            outcome: 'canceled',
          })
          nextTurn.splice(turnIdx, 1)
          return true
        }
        const stepIdx = nextStep.findIndex(m => m.id === messageId)
        if (stepIdx !== -1) {
          session.append('agent/inbox/spliced', {
            target: 'next-step',
            start: stepIdx,
            removedCount: 1,
            inserted: [],
            outcome: 'canceled',
          })
          nextStep.splice(stepIdx, 1)
          return true
        }
        return false
      },
    },
  } as unknown as Agent

  const disposeReg = await ctx.agents.register(agent)
  return { agent, session, injectSpy, followupSpy, resumeSpy, disposeReg, scopeFiber }
}

async function setupContext(config: ToolJobs.Config = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs, config)
  const proj = await ctx.sessionProjections.register(jobCallbackProjectionDefinition)
  return { ctx, proj }
}

describe('job callback transaction and durability', () => {
  it('fails closed for a legacy registry when automatic delivery is enabled', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(LocalJobRegistry)
    vi.spyOn(ctx.jobs, 'events', 'get').mockReturnValue({ subscribe: () => () => {} })
    await expect(ctx.plugin(ToolJobs)).rejects.toThrow('requires a job registry with beforeSettled support')
    await expect(ctx.plugin(ToolJobs, { autoDelivery: false })).resolves.toBeDefined()
    await ctx.fiber.dispose()
  })

  it('registers job/callback in KNOWN_SESSION_EVENT_TYPES', () => {
    expect(KNOWN_SESSION_EVENT_TYPES.has('job/callback')).toBe(true)
    expect(KNOWN_SESSION_EVENT_TYPES.has('job/callback-delivered')).toBe(true)
  })

  it('disables automatic delivery when autoDelivery is false while keeping manual job_output', async () => {
    const { ctx, proj } = await setupContext({ autoDelivery: false })
    const { agent, session, injectSpy, followupSpy } = await createDurableAgent(ctx, 'disabled-sess')
    const p = makeProducer(agent.id, 'echo hi')
    const jobId = ctx.jobs.start(p.spec)

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await tick()

    expect(followupSpy).not.toHaveBeenCalled()
    expect(injectSpy).not.toHaveBeenCalled()
    expect(proj.stateOf(session).callbacks[jobId]).toBeUndefined()
    const read = ctx.jobs.read(jobId, agent.id)
    expect(read.job.status).toBe('completed')
    await ctx.fiber.dispose()
  })

  it('skips subagents but permits an ordinary fork with a parentSession', async () => {
    const { ctx, proj } = await setupContext()
    const sub1 = await createDurableAgent(ctx, 'sub-origin', { origin: 'subagent' })
    const sub2 = await createDurableAgent(ctx, 'sub-parent', { parentSession: brandString<SessionId>('root-1') })

    const p1 = makeProducer(sub1.agent.id)
    const p2 = makeProducer(sub2.agent.id)
    const id1 = ctx.jobs.start(p1.spec)
    const id2 = ctx.jobs.start(p2.spec)
    p1.settle({ status: 'completed' })
    p2.settle({ status: 'completed' })
    await tick()

    expect(sub1.followupSpy).not.toHaveBeenCalled()
    expect(sub1.injectSpy).not.toHaveBeenCalled()
    expect(sub2.followupSpy).toHaveBeenCalledTimes(1)
    expect(sub2.injectSpy).not.toHaveBeenCalled()
    expect(proj.stateOf(sub1.session).callbacks[id1]).toBeUndefined()
    expect(proj.stateOf(sub2.session).callbacks[id2]).toBeDefined()
    await ctx.fiber.dispose()
  })

  it('skips archived sessions exposed via workspaceRegistry.archivedSessionIds', async () => {
    const { ctx, proj } = await setupContext()
    const { agent, session, followupSpy, injectSpy } = await createDurableAgent(ctx, 'archived-sess')
    const originalGet = ctx.get.bind(ctx)
    const fakeWorkspace: Partial<NonNullable<Context['workspaceRegistry']>> = {
      archivedSessionIds: new Set([agent.id]),
    }
    Reflect.set(ctx, 'get', (name: keyof Context) => (
      name === 'workspaceRegistry' ? fakeWorkspace : originalGet(name)
    ))
    try {
      const p = makeProducer(agent.id)
      const id = ctx.jobs.start(p.spec)
      p.settle({ status: 'completed' })
      await tick()
      expect(followupSpy).not.toHaveBeenCalled()
      expect(injectSpy).not.toHaveBeenCalled()
      expect(proj.stateOf(session).callbacks[id]).toBeUndefined()
    } finally {
      Reflect.set(ctx, 'get', originalGet)
      await ctx.fiber.dispose()
    }
  })

  it('does not reset consecutive wake budget when claiming a tool-jobs notice', async () => {
    const { ctx } = await setupContext({ maxConsecutiveWakes: 1 })
    ctx.on('session/flush', async () => true)
    const { agent, followupSpy, injectSpy } = await createDurableAgent(ctx, 'no-self-reset')

    const p1 = makeProducer(agent.id, 'first')
    ctx.jobs.start(p1.spec)
    p1.settle({ status: 'completed' })
    await tick()
    expect(followupSpy).toHaveBeenCalledTimes(1)

    const noticeMsg = followupSpy.mock.calls[0]![0] as UserMessage
    emitAgentEvent(ctx, agent, 'agent/inbox/claimed', { message: noticeMsg, turn: 1 })

    const p2 = makeProducer(agent.id, 'second')
    ctx.jobs.start(p2.spec)
    p2.settle({ status: 'completed' })
    await tick()
    expect(followupSpy).toHaveBeenCalledTimes(1)
    expect(injectSpy).toHaveBeenCalledTimes(1)

    const humanMsg = createUserMessage({ content: [{ type: 'text', text: 'user turn' }], source: { kind: 'user' } })
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: agent.inbox.nextStep.length, inserted: [humanMsg] })
    agent.session.append('agent/inbox/spliced', { target: 'next-step', start: agent.inbox.nextStep.length, removedCount: 1, inserted: [] })
    emitAgentEvent(ctx, agent, 'agent/inbox/claimed', { message: humanMsg, turn: 2 })

    const p3 = makeProducer(agent.id, 'third')
    ctx.jobs.start(p3.spec)
    p3.settle({ status: 'completed' })
    await tick()
    expect(followupSpy).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('withdraws the intent if consuming a preview throws', async () => {
    const { ctx, proj } = await setupContext()
    const { agent, session } = await createDurableAgent(ctx, 'preview-consume-fails')
    const originalRead = ctx.jobs.read.bind(ctx.jobs)
    vi.spyOn(ctx.jobs, 'read').mockImplementationOnce(() => { throw new Error('injected read failure') })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', result: 'only once' })
    await tick()
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'aborted' })
    expect(originalRead(id, agent.id).result).toBe('only once')
    await ctx.fiber.dispose()
  })

  it('preserves output when callback intent append fails during preparation', async () => {
    const { ctx } = await setupContext()
    const { agent, session } = await createDurableAgent(ctx, 'prepare-append-fails')
    const append = session.append.bind(session)
    vi.spyOn(session, 'append').mockImplementation(((type: Parameters<Session['append']>[0], data: Parameters<Session['append']>[1]) => {
      if (type === 'job/callback') throw new Error('injected append failure')
      return append(type, data)
    }) as Session['append'])
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed', result: 'retained value' })
    await tick()
    expect(ctx.jobs.read(id, agent.id).result).toBe('retained value')
    const events = session.snapshotEvents()
    const marker = events.findIndex(event => event.type === 'job/callback-preparation-failed' && event.data.jobId === id)
    const settled = events.findIndex(event => event.type === 'job/settled' && event.data.jobId === id)
    expect(marker).toBeGreaterThanOrEqual(0)
    expect(settled).toBeGreaterThan(marker)
    await ctx.fiber.dispose()
  })

  it('does not journal settlement when a preparation listener throws', async () => {
    const { ctx } = await setupContext({ autoDelivery: false })
    const { agent, session } = await createDurableAgent(ctx, 'prepare-throws')
    ctx.jobs.events.beforeSettled!({ owners: 'scope' }, () => { throw new Error('prepare failed') })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(ctx.jobs.get(id, agent.id).status).toBe('completed')
    const events = session.snapshotEvents()
    const marker = events.findIndex(event => event.type === 'job/callback-preparation-failed' && event.data.jobId === id)
    const settled = events.findIndex(event => event.type === 'job/settled' && event.data.jobId === id)
    expect(marker).toBeGreaterThanOrEqual(0)
    expect(settled).toBeGreaterThan(marker)
    await ctx.fiber.dispose()
  })

  it('serializes concurrent settlements on the same Agent and delivers each job once', async () => {
    const { ctx, proj } = await setupContext({ maxConsecutiveWakes: 1 })
    const events: SessionEvent[] = []
    ctx.on('session/event', (_session, event) => { events.push(event) })
    ctx.on('session/flush', async () => true)

    const { agent, session, followupSpy, injectSpy } = await createDurableAgent(ctx, 'concurrent-sess')
    const p1 = makeProducer(agent.id, 'job-1')
    const p2 = makeProducer(agent.id, 'job-2')
    const p3 = makeProducer(agent.id, 'job-3')
    const id1 = ctx.jobs.start(p1.spec)
    const id2 = ctx.jobs.start(p2.spec)
    const id3 = ctx.jobs.start(p3.spec)

    p1.settle({ status: 'completed' })
    p2.settle({ status: 'completed' })
    p3.settle({ status: 'completed' })
    await tick()

    expect(followupSpy).toHaveBeenCalledTimes(1)
    expect(injectSpy).toHaveBeenCalledTimes(2)
    const state = proj.stateOf(session)
    expect(state.callbacks[id1]?.status).toBe('delivered')
    expect(state.callbacks[id2]?.status).toBe('delivered')
    expect(state.callbacks[id3]?.status).toBe('delivered')
    const deliveredEvents = events.filter(e => e.type === 'job/callback-delivered')
    expect(deliveredEvents).toHaveLength(3)
    await ctx.fiber.dispose()
  })

  it('does not record confirmed delivered receipt when sessions.flush returns false, and does not duplicate-wake', async () => {
    const { ctx, proj } = await setupContext()
    const { agent, session, followupSpy, injectSpy, resumeSpy } = await createDurableAgent(ctx, 'no-persist-sess')
    const p = makeProducer(agent.id, 'no persist')
    const id = ctx.jobs.start(p.spec)

    p.settle({ status: 'completed' })
    await tick()

    expect(followupSpy).toHaveBeenCalledTimes(1)
    expect(injectSpy).not.toHaveBeenCalled()
    const state = proj.stateOf(session)
    expect(state.callbacks[id]?.status).toBe('pending')
    expect(classifyJobCallback(state, id)).toBe('enqueued-unconfirmed')

    // Subsequent inbox/session events in the same process must not re-wake.
    emitAgentEvent(ctx, agent, 'agent/inbox/inserted', { message: followupSpy.mock.calls[0]![0] as UserMessage })
    await tick()
    expect(followupSpy).toHaveBeenCalledTimes(1)
    expect(resumeSpy).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('does not silently remove an owned foreground job when its owner is absent', async () => {
    const { ctx } = await setupContext()
    const owner = await createDurableAgent(ctx, 'foreground-owner-absent', { status: 'running' })
    const p = makeProducer(owner.agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    await owner.disposeReg()
    await expect(ctx.jobs.removeForeground(id, owner.agent.id)).rejects.toThrow('owner is unavailable')
    expect(ctx.jobs.get(id, owner.agent.id).status).toBe('completed')
    await ctx.fiber.dispose()
  })

  it('only requires a durable flush for foreground removal when a callback exists', async () => {
    const { ctx } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent } = await createDurableAgent(ctx, 'foreground-removal', { status: 'running' })
    const foreground = makeProducer(agent.id)
    const first = ctx.jobs.start(foreground.spec)
    const wait = ctx.jobs.wait(first, 1000, agent.id)
    foreground.settle({ status: 'completed' })
    await wait
    await tick()
    const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
    await expect(ctx.jobs.removeForeground(first, agent.id)).resolves.toBeUndefined()
    expect(flush).not.toHaveBeenCalled()
    flush.mockResolvedValue(true)
    const callback = makeProducer(agent.id)
    const second = ctx.jobs.start(callback.spec)
    callback.settle({ status: 'completed' })
    await tick()
    flush.mockResolvedValue(false)
    await expect(ctx.jobs.removeForeground(second, agent.id)).rejects.toThrow('flush was not acknowledged')
    flush.mockResolvedValue(true)
    await expect(ctx.jobs.removeDurably(second, agent.id)).resolves.toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('rejects durable removal of a running job before preparing withdrawal', async () => {
    const { ctx } = await setupContext()
    const { agent, session } = await createDurableAgent(ctx, 'durable-removal-running')
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    await expect(ctx.jobs.removeDurably(id, agent.id)).rejects.toThrow('still running')
    expect(ctx.jobs.get(id, agent.id).status).toBe('running')
    expect(session.snapshotEvents().filter(event => event.type === 'job/callback')).toHaveLength(0)
    p.settle({ status: 'completed' })
    await tick()
    await ctx.fiber.dispose()
  })

  it('does not acknowledge or remove a job if callback withdrawal append fails', async () => {
    const { ctx } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'durable-removal-append-failure', { status: 'running' })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    const original = session.append.bind(session)
    const append = vi.spyOn(session, 'append').mockImplementation(((type: Parameters<Session['append']>[0], data: Parameters<Session['append']>[1]) => {
      if (type === 'job/callback' && 'status' in data && data.status === 'canceled') throw new Error('injected withdrawal failure')
      return original(type, data)
    }) as Session['append'])
    await expect(ctx.jobs.removeDurably(id, agent.id)).rejects.toThrow('injected withdrawal failure')
    expect(ctx.jobs.get(id, agent.id).status).toBe('completed')
    expect(agent.inbox.nextStep).toHaveLength(1)
    append.mockRestore()
    await expect(ctx.jobs.removeDurably(id, agent.id)).resolves.toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('retries an inbox removal failure after recording withdrawal', async () => {
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'durable-inbox-failure', { status: 'running' })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    const remove = vi.spyOn(agent.inbox, 'remove').mockImplementationOnce(() => { throw new Error('injected inbox failure') })
    await expect(ctx.jobs.removeDurably(id, agent.id)).rejects.toThrow('injected inbox failure')
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'removed' })
    expect(ctx.jobs.get(id, agent.id).status).toBe('completed')
    remove.mockRestore()
    await expect(ctx.jobs.removeDurably(id, agent.id)).resolves.toBeUndefined()
    expect(agent.inbox.nextStep).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('coalesces concurrent durable removals for the same caller', async () => {
    const { ctx } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent } = await createDurableAgent(ctx, 'durable-removal-parallel', { status: 'running' })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    const one = ctx.jobs.removeDurably(id, agent.id)
    const two = ctx.jobs.removeDurably(id, agent.id)
    await expect(Promise.all([one, two])).resolves.toEqual([undefined, undefined])
    await ctx.fiber.dispose()
  })

  it('retries failed removal on a replacement Agent sharing the same Session', async () => {
    const { ctx } = await setupContext()
    ctx.on('session/flush', async () => true)
    const original = await createDurableAgent(ctx, 'durable-removal-replaced', { status: 'running' })
    const p = makeProducer(original.agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
    await expect(ctx.jobs.removeDurably(id, original.agent.id)).rejects.toThrow('flush was not acknowledged')
    await original.disposeReg()
    const replacement = await createDurableAgent(ctx, 'durable-removal-replaced', { status: 'running' }, original.session)
    flush.mockResolvedValue(true)
    await expect(ctx.jobs.removeDurably(id, replacement.agent.id)).resolves.toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('acknowledges durable removal only after a successful flush and permits retry', async () => {
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'durable-removal', { status: 'running' })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(proj.stateOf(session).callbacks[id]?.status).toBe('delivered')
    const flush = vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
    await expect(ctx.jobs.removeDurably(id, agent.id)).rejects.toThrow('flush was not acknowledged')
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'removed' })
    await expect(ctx.jobs.removeDurably(id, brandString<SessionId>('intruder'))).rejects.toThrow('another caller')
    flush.mockResolvedValue(true)
    await expect(ctx.jobs.removeDurably(id, agent.id)).resolves.toBeUndefined()
    expect(agent.inbox.nextStep).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('withdraws an unconsumed receipted notice when its job is removed', async () => {
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'remove-receipt', { status: 'running' })
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(proj.stateOf(session).callbacks[id]?.status).toBe('delivered')
    expect(agent.inbox.nextStep).toHaveLength(1)
    ctx.jobs.remove(id, agent.id)
    expect(agent.inbox.nextStep).toHaveLength(0)
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'removed' })
    await ctx.fiber.dispose()
  })

  it('does not wake a canceled callback when inbox removal throws during wake flush', async () => {
    const { ctx, proj } = await setupContext()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    ctx.on('session/flush', async () => {
      if (++calls === 3) await gate
      return true
    })
    const { agent, session, resumeSpy } = await createDurableAgent(ctx, 'remove-during-wake')
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(calls).toBe(3)
    vi.spyOn(agent.inbox, 'remove').mockImplementationOnce(() => { throw new Error('injected inbox failure') })
    ctx.jobs.remove(id, agent.id)
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'removed' })
    release()
    await tick()
    expect(resumeSpy).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('does not write a receipt when remove races the first flush', async () => {
    const { ctx, proj } = await setupContext()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    ctx.on('session/flush', async () => {
      if (first) { first = false; await gate }
      return true
    })
    const { agent, session, resumeSpy } = await createDurableAgent(ctx, 'remove-during-flush')
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(agent.inbox.nextTurn).toHaveLength(1)
    ctx.jobs.remove(id, agent.id)
    release()
    await tick()
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'removed' })
    expect(session.snapshotEvents().filter(event => event.type === 'job/callback-delivered')).toHaveLength(0)
    expect(resumeSpy).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('preserves inbox cancellation while the first flush is pending', async () => {
    const { ctx, proj } = await setupContext()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let first = true
    ctx.on('session/flush', async () => {
      if (first) { first = false; await gate }
      return true
    })
    const { agent, session, resumeSpy } = await createDurableAgent(ctx, 'cancel-during-flush')
    const p = makeProducer(agent.id)
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()
    expect(agent.inbox.nextTurn).toHaveLength(1)
    agent.inbox.remove(agent.inbox.nextTurn[0]!.id)
    release()
    await tick()
    expect(proj.stateOf(session).callbacks[id]).toMatchObject({ status: 'canceled', reason: 'inbox-canceled' })
    expect(session.snapshotEvents().filter(event => event.type === 'job/callback-delivered')).toHaveLength(0)
    expect(resumeSpy).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('does not record confirmed delivered receipt when sessions.flush rejects', async () => {
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => {
      throw new Error('disk write failed')
    })
    const { agent, session, followupSpy } = await createDurableAgent(ctx, 'flush-reject-sess')
    const p = makeProducer(agent.id, 'reject flush')
    const id = ctx.jobs.start(p.spec)

    p.settle({ status: 'completed' })
    await tick()

    expect(followupSpy).toHaveBeenCalledTimes(1)
    expect(proj.stateOf(session).callbacks[id]?.status).toBe('pending')
    await ctx.fiber.dispose()
  })

  it('distinguishes pre-splice throw from post-splice wakeDriver throw and retries with the same messageId', async () => {
    let failMode: 'pre-splice' | 'post-splice' | 'none' = 'pre-splice'
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => true)

    const { agent, session, followupSpy, resumeSpy } = await createDurableAgent(ctx, 'throw-modes', {
      followupBehavior(msg, sess, nextTurn) {
        if (failMode === 'pre-splice') {
          throw new Error('pre-splice boom')
        }
        sess.append('agent/inbox/spliced', {
          target: 'next-turn',
          start: nextTurn.length,
          inserted: [msg],
        })
        nextTurn.push(msg)
        if (failMode === 'post-splice') {
          throw new Error('wakeDriver boom')
        }
      },
    })

    const p = makeProducer(agent.id, 'retryable')
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()

    const afterPreThrow = proj.stateOf(session)
    expect(afterPreThrow.callbacks[id]?.status).toBe('pending')
    expect(classifyJobCallback(afterPreThrow, id)).toBe('intent-only')
    const originalMessageId = afterPreThrow.callbacks[id]!.messageId
    const preCalls = followupSpy.mock.calls.length

    // Now allow splice to commit but simulate wakeDriver throw.
    failMode = 'post-splice'
    session.append('turn/start', { turn: 1 })
    await tick()
    const afterPostThrow = proj.stateOf(session)
    expect(classifyJobCallback(afterPostThrow, id)).toBe('confirmed')
    expect(afterPostThrow.callbacks[id]?.messageId).toBe(originalMessageId)
    expect(followupSpy).toHaveBeenCalledTimes(preCalls + 1)
    for (const call of followupSpy.mock.calls) expect((call[0] as UserMessage).id).toBe(originalMessageId)
    expect(afterPostThrow.inbox['next-turn']).toEqual([originalMessageId])
    expect(resumeSpy).toHaveBeenCalledTimes(1)
    await ctx.fiber.dispose()
  })

  it('does not confirm delivered if receipt append throws', async () => {
    const { ctx, proj } = await setupContext()
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'receipt-append-fail')
    const originalAppend = session.append.bind(session)
    vi.spyOn(session, 'append').mockImplementation(((type: Parameters<Session['append']>[0], data: Parameters<Session['append']>[1]) => {
      if (type === 'job/callback-delivered') {
        throw new Error('append delivered failed')
      }
      return originalAppend(type, data)
    }) as Session['append'])

    const p = makeProducer(agent.id, 'append fail')
    const id = ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()

    const state = proj.stateOf(session)
    expect(state.callbacks[id]?.status).toBe('pending')
    expect(classifyJobCallback(state, id)).toBe('enqueued-unconfirmed')
    await ctx.fiber.dispose()
  })

  it('classifies intent, inbox, consumption, and receipt facts with the pure fold', async () => {
    const { ctx } = await setupContext()
    try {
      for (const expected of ['intent-only', 'enqueued-unconfirmed', 'consumed-unconfirmed', 'confirmed'] as const) {
        const session = ctx.sessions.create(brandString<SessionId>(`fold-${expected}`))
        const jobId = brandString<JobId>(`job-${expected}`)
        const message = createUserMessage({
          content: [{ type: 'text', text: 'retained notice' }],
          source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId },
        })
        let state = jobCallbackProjectionDefinition.init(session.header, session.inheritedEventCount)
        state = jobCallbackProjectionDefinition.apply(state, session.append('job/callback', {
          jobId, owner: session.id, status: 'pending', message,
          deliveryMode: 'followup', inline: true, createdAt: Date.now(),
        }))
        if (expected !== 'intent-only') {
          state = jobCallbackProjectionDefinition.apply(state, session.append('agent/inbox/spliced', {
            target: 'next-turn', start: 0, inserted: [message],
          }))
        }
        if (expected === 'consumed-unconfirmed') {
          state = jobCallbackProjectionDefinition.apply(state, session.append('agent/inbox/spliced', {
            target: 'next-turn', start: 0, removedCount: 1, inserted: [],
          }))
          state = jobCallbackProjectionDefinition.apply(state, session.append('user/message', message, { surfaceOp: 'append' }))
        }
        if (expected === 'confirmed') {
          state = jobCallbackProjectionDefinition.apply(state, session.append('job/callback-delivered', {
            jobId, owner: session.id, messageId: message.id,
            deliveryMode: 'followup', deliveredAt: Date.now(),
          }))
        }
        expect(classifyJobCallback(state, jobId)).toBe(expected)
        expect(state.callbacks[jobId]?.messageId).toBe(message.id)
        expect(state.callbacks[jobId]?.status).toBe(expected === 'confirmed' ? 'delivered' : 'pending')
        expect(state.callbacks[jobId]?.consumed).toBe(expected === 'consumed-unconfirmed')
        expect(state.inbox['next-turn']).toEqual(
          expected === 'enqueued-unconfirmed' || expected === 'confirmed' ? [message.id] : [],
        )
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('retains collection across missing, failed and unrelated results, but commits the matching success', async () => {
    const { ctx } = await setupContext()
    const session = ctx.sessions.create(brandString<SessionId>('collection-prefix-fold'))
    const jobId = brandString<JobId>('collection-prefix-job')
    const callId = brandString<ToolCallId>('collection-call')
    const other = brandString<ToolCallId>('unrelated-call')
    const notice = createUserMessage({ content: [{ type: 'text', text: 'notice' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId } })
    const events: SessionEvent[] = [
      session.append('job/callback', { jobId, owner: session.id, status: 'pending', message: notice, deliveryMode: 'inject', inline: false, held: 'held', createdAt: 1 }),
      session.append('job/callback-collection', { jobId, owner: session.id, messageId: notice.id, callId, text: 'held', job: { id: jobId, kind: 'bash', label: 'x', status: 'completed', startedAt: 1 } }),
    ]
    const replay = (rows: SessionEvent[], owner = session.id) => rows.reduce(
      (state, event) => jobCallbackProjectionDefinition.apply(state, event),
      jobCallbackProjectionDefinition.init({ ...session.header, id: owner }, session.inheritedEventCount),
    )
    expect(replay(events).callbacks[jobId]?.collection?.text).toBe('held')
    const result = (id: ToolCallId, isError: boolean) => session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId: id, isError, content: [{ type: 'text', text: 'result' }] }),
    }, { surfaceOp: 'append' })
    expect(replay([...events, result(other, false)]).callbacks[jobId]?.collection?.text).toBe('held')
    expect(replay([...events, result(callId, true)]).callbacks[jobId]?.collection?.text).toBe('held')
    expect(replay([...events, result(callId, false)]).callbacks[jobId]).toMatchObject({ status: 'canceled', reason: 'collected' })
    expect(replay(events, brandString<SessionId>('foreign-collection')).callbacks[jobId]).toBeUndefined()
    const legacy = session.append('job/callback', { jobId, owner: session.id, status: 'canceled', messageId: notice.id, reason: 'collected', canceledAt: 2 })
    expect(replay([events[0]!, legacy]).callbacks[jobId]).toMatchObject({ status: 'canceled', reason: 'collected' })
    await ctx.fiber.dispose()
  })

  it('ignores inherited owner callbacks and late receipts after cancellation', async () => {
    const { ctx } = await setupContext()
    const session = ctx.sessions.create(brandString<SessionId>('callback-parent'))
    const jobId = brandString<JobId>('owned-job')
    const notice = createUserMessage({ content: [{ type: 'text', text: 'done' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId } })
    const pending = session.append('job/callback', { jobId, owner: session.id, status: 'pending', message: notice, deliveryMode: 'followup', inline: false, createdAt: 1 })
    const canceled = session.append('job/callback', { jobId, owner: session.id, status: 'canceled', messageId: notice.id, reason: 'removed', canceledAt: 2 })
    const receipt = session.append('job/callback-delivered', { jobId, owner: session.id, messageId: notice.id, deliveryMode: 'followup', deliveredAt: 3 })
    const events = [pending, canceled, receipt]
    const parentState = events.reduce(
      (state, event) => jobCallbackProjectionDefinition.apply(state, event),
      jobCallbackProjectionDefinition.init(session.header, session.inheritedEventCount),
    )
    expect(parentState.callbacks[jobId]?.status).toBe('canceled')
    const forkHeader = { ...session.header, id: brandString<SessionId>('callback-fork') }
    const forkState = events.reduce(
      (state, event) => jobCallbackProjectionDefinition.apply(state, event),
      jobCallbackProjectionDefinition.init(forkHeader, session.inheritedEventCount),
    )
    expect(forkState.callbacks[jobId]).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('replays the wake budget and resets it only on a claimed user inbox item', async () => {
    const { ctx } = await setupContext()
    const session = ctx.sessions.create(brandString<SessionId>('budget-replay'))
    const jobId = brandString<JobId>('budget-job')
    const notice = createUserMessage({ content: [{ type: 'text', text: 'done' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId } })
    const human = createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })
    const events: SessionEvent[] = []
    for (let i = 0; i < 3; i++) events.push(session.append('job/callback-wake', { jobId, owner: session.id, messageId: notice.id }))
    const replay = (items: SessionEvent[]) => items.reduce(
      (state, event) => jobCallbackProjectionDefinition.apply(state, event),
      jobCallbackProjectionDefinition.init(session.header, session.inheritedEventCount),
    )
    expect(replay(events).wakeCount).toBe(3)
    events.push(session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [human] }))
    expect(replay(events).wakeCount).toBe(3)
    const canceled = session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' })
    expect(replay([...events, canceled]).wakeCount).toBe(3)
    events.push(session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }))
    expect(replay(events).wakeCount).toBe(0)
    const forkHeader = { ...session.header, id: brandString<SessionId>('ordinary-fork') }
    const forkState = events.reduce(
      (state, event) => jobCallbackProjectionDefinition.apply(state, event),
      jobCallbackProjectionDefinition.init(forkHeader, session.inheritedEventCount),
    )
    expect(forkState.wakeCount).toBe(0)
    await ctx.fiber.dispose()
  })

  it('matches full replay when restoring a projection checkpoint and replaying its suffix', async () => {
    const { ctx } = await setupContext()
    const captured: SessionEvent[] = []
    ctx.on('session/event', (_s, ev) => { captured.push(ev) })
    ctx.on('session/flush', async () => true)
    const { agent, session } = await createDurableAgent(ctx, 'checkpoint-sess')
    const p = makeProducer(agent.id, 'checkpoint-job')
    ctx.jobs.start(p.spec)
    p.settle({ status: 'completed' })
    await tick()

    const fullState = captured.reduce(
      (st, ev) => jobCallbackProjectionDefinition.apply(st, ev),
      jobCallbackProjectionDefinition.init(session.header, session.inheritedEventCount),
    )
    const cut = Math.max(1, Math.floor(captured.length / 2))
    const prefixState = captured.slice(0, cut).reduce(
      (st, ev) => jobCallbackProjectionDefinition.apply(st, ev),
      jobCallbackProjectionDefinition.init(session.header, session.inheritedEventCount),
    )
    const parsedCheckpoint = jobCallbackProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(prefixState)))
    const suffixState = captured.slice(cut).reduce(
      (st, ev) => jobCallbackProjectionDefinition.apply(st, ev),
      parsedCheckpoint,
    )
    expect(suffixState).toEqual(fullState)
    await ctx.fiber.dispose()
  })

  it('completes end-to-end through real AgentLoop and ScriptedAdapter with durable job/callback receipt', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolJobs)
    const proj = await ctx.sessionProjections.register(jobCallbackProjectionDefinition)

    ctx.on('session/flush', async () => true)
    const userMessages: UserMessage[] = []
    ctx.on('session/event', (_s, ev) => {
      if (ev.type === 'user/message') userMessages.push(ev.data)
    })

    const adapter = new ScriptedAdapter([
      textChunks('turn 1 waiting on background job'),
      textChunks('turn 2 consumed completion notice'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)

    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>('real-loop-callback'),
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const agent = handle.agent
    const p = makeProducer(agent.id, 'real loop job')
    const jobId = ctx.jobs.start(p.spec)

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    p.settle({ status: 'completed', detail: 'exit code: 0' })
    await agent.whenIdle()
    await tick()

    const noticeLogs = userMessages.filter(m => m.source.kind === 'tool-jobs')
    expect(noticeLogs).toHaveLength(1)
    expect(noticeLogs[0]!.source.kind === 'tool-jobs' && noticeLogs[0]!.source.jobId).toBe(jobId)
    const finalEntry = proj.stateOf(agent.session).callbacks[jobId]
    expect(finalEntry?.status).toBe('delivered')
    expect(finalEntry?.consumed).toBe(true)

    await handle.dispose()
    await ctx.fiber.dispose()
  })
})
