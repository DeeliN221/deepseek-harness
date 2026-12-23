/** Project task ledger: durable records, turn updates, restart recovery, watchdog, and the Remote view. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createLiveSession, mountAgentLoopTestDependencies, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { projectTaskDomain, type ProjectTaskRecord } from '../src/domain.ts'
import { ProjectTaskLedger } from '../src/task-ledger.ts'
import type { ProjectTaskLedgerView } from '../src/types.ts'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const parentId = brandString<SessionId>('parent')
const childId = brandString<SessionId>('child')

function initial(over: Partial<ProjectTaskRecord> = {}): ProjectTaskRecord {
  return {
    parentSessionId: parentId, cwd: '/project', title: 'Check exports', dispatchMessageId: 'dispatch-1',
    status: 'running', attentionDismissed: false, steerCount: 0, updatedAt: 1, ...over,
  }
}

type LiveAgent = Agent & { readonly followup: ReturnType<typeof vi.fn> }

async function liveAgent(ctx: Context, id: SessionId, status: Agent['status'] = 'idle') {
  const session = await createLiveSession(ctx, { id })
  const followup = vi.fn()
  const agent = {
    id: session.id, session, ctx: ctx.extend(), options: {}, status, inbox: unsupportedInbox(),
    send() {}, followup, steer() {}, inject() {}, cancel() {},
    whenIdle: async () => {}, runMaintenance: (operation: (signal: AbortSignal) => unknown) => operation(new AbortController().signal),
  } as never as LiveAgent
  const detach = ctx.agents.enter(agent)
  ctx.effect(() => detach)
  return { agent, detach, followup, session }
}

async function seedPool(pool: MemoryMediaPool, records: ReadonlyArray<readonly [SessionId, ProjectTaskRecord]>): Promise<void> {
  const ctx = new Context()
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(pool)
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  const domain = await facility.open(projectTaskDomain)
  for (const [id, record] of records) await domain.table('tasks').put(id, record)
  await domain.close()
  await ctx.fiber.dispose()
}

interface BenchOptions {
  readonly pool?: MemoryMediaPool
  readonly seed?: ReadonlyArray<readonly [SessionId, ProjectTaskRecord]>
  readonly resolve?: Readonly<Record<string, 'idle' | 'running' | 'not-found'>>
  readonly watchdogIntervalMs?: number
}

async function bench(options: BenchOptions = {}) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Storage)
  const pool = options.pool ?? new MemoryMediaPool()
  const backend = new MemoryStorageBackend(pool)
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  if (options.seed !== undefined) {
    const seeding = await facility.open(projectTaskDomain)
    for (const [id, record] of options.seed) await seeding.table('tasks').put(id, record)
    await seeding.close()
  }
  const parent = await liveAgent(ctx, parentId)
  const resolveAgent = vi.fn(async (id: SessionId) => {
    if (id === parentId) return { agent: parent.agent }
    const existing = ctx.agents.get(id)
    if (existing !== undefined) return { agent: existing }
    const behavior = options.resolve?.[String(id)] ?? 'not-found'
    if (behavior === 'not-found') {
      return { error: new RemoteError('session/not-found', `session "${id}" not found`, { sessionId: id }) }
    }
    const created = await liveAgent(ctx, id, behavior)
    return { agent: created.agent }
  })
  const archivedSessionIds: SessionId[] = []
  ctx.provide('workspaceRegistry', { archivedSessionIds } as never)
  ctx.provide('sessionController', { resolveAgent } as never)
  const domain = await facility.open(projectTaskDomain)
  const ledger = new ProjectTaskLedger(ctx, domain, { watchdogIntervalMs: options.watchdogIntervalMs ?? 0 })
  ledger.start()
  await ledger.whenRecovered()
  return { ctx, ledger, parent, resolveAgent, pool, archivedSessionIds }
}

async function currentView(ledger: ProjectTaskLedger): Promise<ProjectTaskLedgerView> {
  const controller = new AbortController()
  const iterator = ledger.watch(controller.signal)[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done === true) throw new Error('ledger watch ended before its baseline')
    return first.value
  } finally {
    controller.abort()
    await iterator.return?.()
  }
}

async function waitForView(
  ledger: ProjectTaskLedger, predicate: (view: ProjectTaskLedgerView) => boolean,
): Promise<ProjectTaskLedgerView> {
  let latest: ProjectTaskLedgerView | undefined
  await vi.waitFor(async () => {
    latest = await currentView(ledger)
    if (!predicate(latest)) throw new Error('ledger view not ready')
  })
  return latest as ProjectTaskLedgerView
}

describe('ProjectTaskLedger', () => {
  it('reports turn ends, records the last report, counts steering and updates status', async () => {
    const { ctx, ledger, parent } = await bench()
    await ledger.registerTask(childId, initial())
    const child = await createLiveSession(ctx, { id: childId })
    child.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: '补充要求' }],
    }), { surfaceOp: 'append' })
    child.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: '完成' }], source: { provider: 'mock', model: 'mock' } }),
      stream: [],
    }, { surfaceOp: 'append' })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    let view = await waitForView(ledger, current => current.tasks[0]?.status === 'completed')
    expect(view.tasks[0]).toMatchObject({ status: 'completed', steerCount: 1, attentionDismissed: false })
    expect(view.tasks[0]?.lastReport).toMatchObject({ turn: 1, reason: 'completed' })
    expect(view.tasks[0]?.lastReport?.messageId).toBeTruthy()
    await vi.waitFor(() => { expect(parent.followup).toHaveBeenCalledTimes(1) })
    const content = JSON.stringify(parent.followup.mock.calls[0]?.[0]?.content)
    expect(content).toContain('reported completed')
    expect(content).toContain('完成')

    child.append('turn/start', { turn: 2 })
    child.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })
    view = await waitForView(ledger, current => current.tasks[0]?.status === 'blocked')
    expect(view.tasks[0]?.attentionDismissed).toBe(false)
    await ctx.projectTasks.dismissAttention({ sessionIds: [childId, brandString<SessionId>('unknown')] })
    view = await waitForView(ledger, current => current.tasks[0]?.attentionDismissed === true)

    child.append('turn/start', { turn: 3 })
    child.append('turn/end', { turn: 3, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } } })
    view = await waitForView(ledger, current => current.tasks[0]?.status === 'failed')
    expect(view.tasks[0]?.attentionDismissed).toBe(false)
    child.append('turn/start', { turn: 4 })
    child.append('turn/end', { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    view = await waitForView(ledger, current => current.tasks[0]?.status === 'canceled')
    // A Host disposal keeps the task running for the next Host start to recover.
    child.append('turn/start', { turn: 5 })
    child.append('turn/end', { turn: 5, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
    await vi.waitFor(async () => {
      const current = await currentView(ledger)
      expect(current.tasks[0]?.lastReport).toMatchObject({ turn: 4, reason: 'aborted' })
    })
  })

  it('records structured worker reports, questions and explicit results without duplicate turn-end relays', async () => {
    const { ctx, ledger, parent } = await bench()
    await ledger.registerTask(childId, initial())
    const child = await createLiveSession(ctx, { id: childId })
    child.append('turn/start', { turn: 1 })
    let view = await ledger.reportWorkerTask(childId, { state: 'progress', summary: '正在检查导出' })
    expect(view).toMatchObject({
      status: 'running', workerReport: { state: 'progress', summary: '正在检查导出', turn: 1 }, attentionDismissed: false,
    })
    expect(parent.followup).not.toHaveBeenCalled()
    view = await ledger.reportWorkerTask(childId, {
      state: 'progress', summary: '需要确认环境', question: '用哪个环境验证？',
    })
    expect(view).toMatchObject({
      status: 'running', question: { text: '用哪个环境验证？' }, attentionDismissed: false,
    })
    expect(parent.followup).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(parent.followup.mock.calls[0]?.[0]?.content)).toContain('用哪个环境验证？')
    view = await ledger.reportWorkerTask(childId, { state: 'progress', summary: '继续检查' })
    expect(view).toMatchObject({ status: 'running', question: { text: '用哪个环境验证？' } })
    expect(parent.followup).toHaveBeenCalledTimes(1)
    view = await ledger.reportWorkerTask(childId, { state: 'ready', summary: '已完成并验证' })
    expect(view).toMatchObject({
      status: 'ready', attentionDismissed: false, lastReport: { turn: 1, reason: 'ready' },
    })
    expect(view?.question).toBeUndefined()
    expect(view?.workerReport).toMatchObject({ state: 'ready', summary: '已完成并验证', turn: 1 })
    expect(parent.followup).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(parent.followup.mock.calls[1]?.[0]?.content)).toContain('reported ready')
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    view = await currentView(ledger).then(current => current.tasks[0])
    expect(view?.status).toBe('ready')
    expect(parent.followup).toHaveBeenCalledTimes(2)
    expect(await ledger.reportWorkerTask(brandString<SessionId>('unknown'), { state: 'progress', summary: 'x' })).toBeUndefined()
  })

  it('turns a progress report into waiting when its turn ends and keeps the question until cleared', async () => {
    const { ctx, ledger, parent } = await bench()
    await ledger.registerTask(childId, initial())
    const child = await createLiveSession(ctx, { id: childId })
    child.append('turn/start', { turn: 1 })
    await ledger.reportWorkerTask(childId, { state: 'progress', summary: '阶段完成', question: '继续吗？' })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitForView(ledger, current => current.tasks[0]?.status === 'waiting')
    expect((await currentView(ledger)).tasks[0]).toMatchObject({
      status: 'waiting', question: { text: '继续吗？' }, lastReport: { turn: 1, reason: 'waiting' },
    })
    expect(parent.followup).toHaveBeenCalledTimes(2)
    child.append('turn/start', { turn: 2 })
    await ledger.reportWorkerTask(childId, { state: 'progress', summary: '继续中', question: '' })
    const view = await currentView(ledger)
    expect(view.tasks[0]?.question).toBeUndefined()
    expect(view.tasks[0]?.status).toBe('running')
  })

  it('truncates long replies, drops interrupted assistant text, and maps every turn-end reason', async () => {
    const { ctx, ledger, parent } = await bench()
    await ledger.registerTask(childId, initial())
    ledger.start()
    const child = await createLiveSession(ctx, { id: childId })
    child.append('user/message', createUserMessage({
      source: { kind: 'agent-message', form: 'relay', senderSessionId: parentId },
      content: [{ type: 'text', text: 'delegated' }],
    }), { surfaceOp: 'append' })
    child.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: `${'a'.repeat(3999)}\uD83D\uDE00b` }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitForView(ledger, current => current.tasks[0]?.status === 'completed')
    await vi.waitFor(() => { expect(parent.followup).toHaveBeenCalledTimes(1) })
    const long = JSON.stringify(parent.followup.mock.calls[0]?.[0]?.content)
    expect(long).toContain('reported completed')
    expect(long).toContain('…')

    child.append('turn/start', { turn: 2 })
    child.append('assistant/message', {
      turn: 2, step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'dropped' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
      interrupted: true,
    }, { surfaceOp: 'append' })
    child.append('turn/end', { turn: 2, reason: { kind: 'blocked' } })
    await waitForView(ledger, current => current.tasks[0]?.status === 'blocked')
    await vi.waitFor(() => { expect(parent.followup).toHaveBeenCalledTimes(2) })
    const blocked = JSON.stringify(parent.followup.mock.calls[1]?.[0]?.content)
    expect(blocked).toContain('reported blocked')
    expect(blocked).not.toContain('dropped')

    child.append('turn/start', { turn: 3 })
    child.append('turn/end', { turn: 3, reason: { kind: 'forked' } })
    child.append('turn/start', { turn: 4 })
    child.append('turn/end', { turn: 4, reason: { kind: 'interrupted' } })
    await waitForView(ledger, current => current.tasks[0]?.status === 'interrupted')
    child.append('turn/start', { turn: 5 })
    child.append('turn/end', { turn: 5, reason: { kind: 'custom-extension' } as never })
    await waitForView(ledger, current => current.tasks[0]?.lastReport?.turn === 5 && current.tasks[0]?.status === 'failed')
    child.append('turn/start', { turn: 6 })
    child.append('turn/end', { turn: 5, reason: { kind: 'max-tokens' } })
    await vi.waitFor(async () => {
      expect((await currentView(ledger)).tasks[0]?.lastReport?.reason).toBe('max-tokens')
    })
  })

  it('resolves a detached calling Session and ignores dismissal of an already dismissed task', async () => {
    const { ctx, ledger, parent } = await bench()
    await ledger.registerTask(childId, initial())
    await ctx.projectTasks.dismissAttention({ sessionIds: [childId] })
    await ctx.projectTasks.dismissAttention({ sessionIds: [childId] })
    expect((await currentView(ledger)).tasks[0]?.attentionDismissed).toBe(true)
    parent.detach()
    const child = await createLiveSession(ctx, { id: childId })
    child.append('turn/start', { turn: 1 })
    child.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'boom' } } })
    await waitForView(ledger, current => current.tasks[0]?.status === 'failed')
    await vi.waitFor(() => { expect(parent.followup).toHaveBeenCalledTimes(1) })
  })

  it('keeps a running task alive, marks idle ones resumable and missing ones interrupted once at startup', async () => {
    const alive = brandString<SessionId>('alive')
    const idle = brandString<SessionId>('idle')
    const missing = brandString<SessionId>('missing')
    const pool = new MemoryMediaPool()
    await seedPool(pool, [
      [alive, initial({ title: 'Alive' })],
      [idle, initial({ title: 'Idle' })],
      [missing, initial({ title: 'Missing' })],
      [childId, initial({ title: 'Completed', status: 'completed' })],
    ])

    const second = await bench({
      pool,
      resolve: { [String(alive)]: 'running', [String(idle)]: 'idle', [String(missing)]: 'not-found' },
    })
    let view = await second.ledger.whenRecovered().then(() => currentView(second.ledger))
    const byId = new Map(view.tasks.map(task => [task.sessionId, task]))
    expect(byId.get(alive)?.status).toBe('running')
    expect(byId.get(idle)?.status).toBe('resumable')
    expect(byId.get(idle)?.attentionDismissed).toBe(false)
    expect(byId.get(missing)?.status).toBe('interrupted')
    expect(byId.get(childId)?.status).toBe('completed')
    await vi.waitFor(() => { expect(second.parent.followup).toHaveBeenCalledTimes(2) })
    const notices = second.parent.followup.mock.calls.map(call => JSON.stringify(call[0]?.content)).join('\n')
    expect(notices).toContain('is resumable')
    expect(notices).toContain('cannot be resumed')
    expect(notices).not.toContain(String(alive))

    // Another Host start does not repeat the one-time notices.
    await second.ctx.fiber.dispose()
    const third = await bench({ pool, resolve: { [String(alive)]: 'running' } })
    view = await currentView(third.ledger)
    expect(view.tasks.find(task => task.sessionId === idle)?.status).toBe('resumable')
    expect(view.tasks.find(task => task.sessionId === missing)?.status).toBe('interrupted')
    expect(third.parent.followup).not.toHaveBeenCalled()
  })

  it('marks a task lost once the watchdog finds its Agent gone and notifies the parent once', async () => {
    const { ctx, ledger, parent } = await bench({ watchdogIntervalMs: 10 })
    await ledger.registerTask(childId, initial())
    const view = await waitForView(ledger, current => current.tasks[0]?.status === 'lost')
    expect(view.tasks[0]).toMatchObject({ status: 'lost', attentionDismissed: false })
    await vi.waitFor(() => { expect(parent.followup).toHaveBeenCalledTimes(1) })
    expect(JSON.stringify(parent.followup.mock.calls[0]?.[0]?.content)).toContain('no longer live')
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(parent.followup).toHaveBeenCalledTimes(1)
    // A recorded task whose live Agent is idle with an empty inbox is lost as well.
    const idleId = brandString<SessionId>('idle-lost')
    const idle = await liveAgent(ctx, idleId, 'idle')
    await ledger.registerTask(idleId, initial())
    await waitForView(ledger, current => current.tasks.some(task => task.sessionId === idleId && task.status === 'lost'))
    expect(parent.followup).toHaveBeenCalledTimes(2)
    expect(idle.agent.status).toBe('idle')
  })

  it('persists a running record across Host restarts and streams the ledger baseline and changes', async () => {
    const pool = new MemoryMediaPool()
    const first = await bench({ pool })
    await first.ledger.registerTask(childId, initial({ title: 'Persisted' }))
    await first.ctx.fiber.dispose()

    const second = await bench({ pool, resolve: { [String(childId)]: 'running' } })
    const controller = new AbortController()
    const iterator = second.ledger.watch(controller.signal)[Symbol.asyncIterator]()
    const baseline = await iterator.next()
    expect(baseline.value.tasks).toMatchObject([{ sessionId: childId, title: 'Persisted', status: 'running', steerCount: 0 }])
    const pending = iterator.next()
    const changed = brandString<SessionId>('changed')
    await second.ledger.registerTask(changed, initial({ title: 'Changed' }))
    const { value } = await pending as IteratorResult<ProjectTaskLedgerView, ProjectTaskLedgerView>
    expect(value.tasks.map(task => task.sessionId)).toContain(changed)
    controller.abort()
    const ended = await iterator.next()
    expect(ended.done).toBe(true)
    await second.ctx.projectTasks.dismissAttention({ sessionIds: [changed] })
    expect((await currentView(second.ledger)).tasks.find(task => task.sessionId === changed)?.attentionDismissed).toBe(true)
  })
})
