/** Project dispatch with a real Agent loop, permission projections and controlled model replies. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import PermissionPresets from '@deepseek-ai/dsh-permission-presets'
import PlanMode from '@deepseek-ai/dsh-plan-mode'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import Approval from '@deepseek-ai/dsh-user-approval'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as SessionControl from '../src/index.ts'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const parentId = brandString<SessionId>('caller')
const childId = brandString<SessionId>('project')
const args = { cwd: '/project', title: '  Review  ', prompt: 'Review the change and report risks.' }

class Replies extends LlmAdapter {
  readonly entered = Promise.withResolvers<undefined>()
  readonly release = Promise.withResolvers<undefined>()
  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model, fast: { default: false } })
  }

  async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    if (request.sessionId === parentId) this.entered.resolve(undefined)
    await this.release.promise
    request.signal?.throwIfAborted()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Reviewed the project.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup(options: { relay?: boolean; activePlan?: boolean; watchdogIntervalMs?: number } = {}) {
  const ctx = new Context()
  const replies = new Replies()
  onTestFinished(async () => {
    replies.release.resolve(undefined)
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Storage)
  const backend = new MemoryStorageBackend(new MemoryMediaPool())
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(Approval, { policy: 'ask' })
  ctx.provide('shell', { sandboxMode: 'workspace-write' } as Context['shell'])
  await ctx.plugin(PermissionPresets)
  await ctx.plugin(PlanMode, { section: 'Plan only.' })
  ctx.llm.registerAdapter(['fixture'], replies)
  const parent = await loop.create(parentId, { provider: 'fixture', model: 'chosen' }, { cwd: '/parent' })
  const workspace = { id: 'workspace', path: args.cwd, sessionIds: [] as SessionId[] }
  const archivedSessionIds: SessionId[] = []
  const create = vi.fn(async () => {
    await ctx.agents.create({
      sessionId: childId,
      agentOptions: { provider: 'fixture', model: 'default' },
      meta: { cwd: args.cwd, parentSession: parentId, origin: 'task' },
    })
    workspace.sessionIds.unshift(childId)
    return { sessionId: childId }
  })
  const rename = vi.fn(async () => ({ title: 'Review' }))
  const resolveAgent = vi.fn(async (id: SessionId) => ({ agent: ctx.agents.get(id) }))
  ctx.provide('sessionController', { create, rename, resolveAgent } as never)
  const resolveByPath = vi.fn(async (cwd: string) => cwd === args.cwd ? workspace : undefined)
  ctx.provide('workspaceRegistry', { archivedSessionIds, resolveByPath } as never)
  const fiber = await ctx.plugin(SessionControl, {
    dispatchProject: true, sendMessage: false,
    ...(options.watchdogIntervalMs === undefined ? {} : { watchdogIntervalMs: options.watchdogIntervalMs }),
  })
  if (options.activePlan) ctx.planMode.set(parent, true)
  parent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Delegate review to the project.' }],
    source: options.relay ? { kind: 'agent-message', form: 'relay', senderSessionId: childId } : { kind: 'user' },
  }))
  await replies.entered.promise
  const call = (input = args, agent: Agent = parent, signal = new AbortController().signal) => executeToolFixture(ctx, {
    name: 'dispatch_project', callId: ToolCallId('dispatch'), arguments: input, agent, signal,
  })
  return { ctx, parent, replies, call, create, rename, fiber, workspace, archivedSessionIds }
}

async function messages(agent: Agent) {
  return (await agent.session.readEvents()).flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'agent-message' ? [event.data] : [])
}

describe('dispatch_project', () => {
  it('registers project_task_report for dispatched sessions and rejects other callers', async () => {
    const { ctx, parent, call } = await setup()
    expect(ctx.tools.get('project_task_report')).toBeDefined()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    parent.model.select({ provider: 'fixture', model: 'chosen', fast: true })
    expect(await call()).toMatchObject({ isError: false })
    const child = ctx.agents.get(childId)!
    const report = (input: Record<string, unknown>, agent: Agent) => executeToolFixture(ctx, {
      name: 'project_task_report', callId: ToolCallId('report'), arguments: input, agent, signal: new AbortController().signal,
    })
    expect(await report({ state: 'ready', summary: '完成' }, child)).toMatchObject({
      isError: false,
      value: { reported: true, state: 'ready' },
    })
    expect(await report({ state: 'ready', summary: '完成', question: '需要决定' }, child)).toMatchObject({
      isError: true,
      error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
    })
    expect(await report({ state: 'progress', summary: '进展' }, parent)).toMatchObject({
      isError: true,
      error: { info: { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' } },
    })
  })

  it('accepts a titled project before its reply and reports that reply to the real sender', async () => {
    const { ctx, parent, replies, call, create, rename, fiber } = await setup()
    expect(ctx.tools.get('session_send_message')).toBeUndefined()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    parent.model.select({ provider: 'fixture', model: 'chosen', fast: true })
    const result = await call()
    expect(result).toMatchObject({ isError: false, value: {
      status: 'accepted', sessionId: childId, parentSessionId: parentId, cwd: args.cwd, title: 'Review',
    } })
    expect(create).toHaveBeenCalledWith({ workspaceId: 'workspace', parentSessionId: parentId, origin: 'task' })
    expect(rename).toHaveBeenCalledWith({ sessionId: childId, title: args.title })
    const child = ctx.agents.get(childId)!
    expect(child.status).toBe('running')
    expect(child.model.current()).toMatchObject({ provider: 'fixture', model: 'chosen', fast: true })
    expect(ctx.approval.overrideOf(child.session)).toBe('never')
    expect(ctx.sandboxPolicy.overrideOf(child.session)).toBe('danger-full-access')
    expect(await messages(parent)).toEqual([])
    expect(await call(args, child)).toMatchObject({ isError: true, error: { info: { code: 'PROJECT_DISPATCH_DENIED' } } })
    replies.release.resolve(undefined)
    await child.whenIdle()
    await parent.whenIdle()
    const [input] = await messages(child)
    expect(input).toMatchObject({
      source: { senderSessionId: parentId, form: 'relay' },
      content: [expect.anything(), { text: args.prompt }, { text: expect.stringContaining('project_task_report') }],
    })
    expect(result).toMatchObject({ value: { messageId: input!.id } })
    const reports = await messages(parent)
    expect(reports).toMatchObject([{ source: { senderSessionId: childId } }])
    expect(JSON.stringify(reports[0]?.content)).toContain('Reviewed the project.')
    child.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow-up in the same task.' }] }))
    await child.whenIdle()
    await parent.whenIdle()
    const afterFollowUp = await messages(parent)
    expect(afterFollowUp).toHaveLength(2)
    expect(JSON.stringify(afterFollowUp[1]?.content)).toContain('Reviewed the project.')
    expect(parent.inbox.nextTurn).toEqual([])
    await fiber.dispose()
    expect(ctx.tools.get('dispatch_project')).toBeUndefined()
  })

  it('reports the first rejected proposal even before a user message is committed', async () => {
    const { ctx, parent, call, replies } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    ctx.on('agent/pre-step', async ({ agent }, next) => agent.id === childId ? { kind: 'reject' as const } : next())
    expect(await call()).toMatchObject({ isError: false })
    const child = ctx.agents.get(childId)!
    await child.whenIdle()
    expect(await messages(child)).toEqual([])
    replies.release.resolve(undefined)
    await parent.whenIdle()
    const reports = await messages(parent)
    expect(reports).toHaveLength(1)
    expect(JSON.stringify(reports[0]?.content)).toContain('blocked')
  })

  it('reports cancellation when the task is removed from the queue before its turn', async () => {
    const { ctx, parent, call, rename, replies } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    rename.mockImplementationOnce(async () => {
      void ctx.agents.get(childId)!.runMaintenance(() => replies.release.promise)
      return { title: 'Review' }
    })
    expect(await call()).toMatchObject({ isError: false })
    const child = ctx.agents.get(childId)!
    expect(child.inbox.nextTurn).toHaveLength(1)
    child.inbox.clear()
    replies.release.resolve(undefined)
    await Promise.all([child.whenIdle(), parent.whenIdle()])
    expect(await messages(child)).toEqual([])
    const reports = await messages(parent)
    expect(reports).toHaveLength(1)
    expect(JSON.stringify(reports[0]?.content)).toContain('canceled')
  })

  it.each(['parent archive', 'child archive', 'plugin unload'])('suppresses first-turn reports after %s', async (change) => {
    const { ctx, parent, call, replies, fiber, archivedSessionIds } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    expect(await call()).toMatchObject({ isError: false })
    const child = ctx.agents.get(childId)!
    if (change === 'plugin unload') await fiber.dispose()
    else archivedSessionIds.push(change === 'parent archive' ? parentId : childId)
    replies.release.resolve(undefined)
    await child.whenIdle()
    await parent.whenIdle()
    expect(await messages(child)).toHaveLength(1)
    expect(await messages(parent)).toEqual([])
    expect(parent.inbox.nextTurn).toEqual([])
  })

  it('preserves a custom read-only and never-approve combination', async () => {
    const { ctx, parent, call } = await setup()
    parent.session.append('sandbox/mode', { mode: 'read-only' })
    parent.session.append('approval/policy', { policy: 'never' })
    const result = await call()
    expect(result).toMatchObject({ isError: false })
    const project = ctx.agents.get(childId)!.session
    expect(ctx.sandboxPolicy.overrideOf(project)).toBe('read-only')
    expect(ctx.approval.overrideOf(project)).toBe('never')
  })

  it('refuses blank instructions, unknown workspaces and a wider workspace-write scope before creation', async () => {
    const { call, create } = await setup()
    for (const input of [{ ...args, title: ' ' }, { ...args, prompt: ' ' }, { ...args, cwd: '/unknown' }]) {
      expect(await call(input)).toMatchObject({ isError: true, error: { info: { code: 'INVALID_ARGS' } } })
    }
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'PROJECT_DISPATCH_DENIED' } } })
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['relay', 'active plan', 'pending plan'])('rejects %s before creating a session', async (reason) => {
    const { ctx, parent, call, create } = await setup({ relay: reason === 'relay', activePlan: reason === 'active plan' })
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    if (reason === 'pending plan') expect(ctx.planMode.set(parent, true)).toBe('queued')
    if (reason === 'active plan') expect(ctx.planMode.get(parent).active).toBe(true)
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'PROJECT_DISPATCH_DENIED' } } })
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['ask', 'never'] as const)('preserves Auto and its %s approval policy', async (policy) => {
    const { ctx, parent, call } = await setup()
    const admit = vi.fn()
    ctx.permissionPresets.registerAuto(admit)
    ctx.permissionPresets.set(parent.session, 'auto')
    if (policy === 'never') parent.session.append('approval/policy', { policy })
    expect(await call()).toMatchObject({ isError: false })
    const project = ctx.agents.get(childId)!.session
    expect(ctx.permissionPresets.current(project)).toBe('auto')
    expect(ctx.approval.overrideOf(project)).toBe(policy)
    expect(admit).toHaveBeenCalledTimes(2)
  })

  it.each(['archive', 'detach', 'permission', 'plan', 'rename failure'])('stops before delivery after %s', async (change) => {
    const { ctx, parent, call, rename, workspace, archivedSessionIds } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    rename.mockImplementationOnce(async () => {
      if (change === 'archive') archivedSessionIds.push(parentId)
      if (change === 'detach') workspace.sessionIds.length = 0
      if (change === 'permission') parent.session.append('sandbox/mode', { mode: 'read-only' })
      if (change === 'plan') ctx.planMode.set(parent, true)
      if (change === 'rename failure') throw new Error('Rename failed')
      return { title: 'Review' }
    })
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'PROJECT_DISPATCH_UNCONFIRMED' } } })
    const child = ctx.agents.get(childId)!
    expect(child.status).toBe('idle')
    expect(child.inbox.nextTurn).toEqual([])
    expect(await messages(child)).toEqual([])
  })

  it('detaches the watcher when inbox acceptance fails', async () => {
    const { ctx, parent, call, rename } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    const report = vi.spyOn(parent, 'followup')
    rename.mockImplementationOnce(async () => {
      const agent = ctx.agents.get(childId)!
      vi.spyOn(agent, 'send').mockImplementationOnce((message) => {
        agent.inbox.append('next-turn', message)
        queueMicrotask(() => { agent.inbox.clear() })
        throw new Error('Inbox unavailable')
      })
      return { title: 'Review' }
    })
    expect(await call()).toMatchObject({ isError: true, error: { info: { code: 'PROJECT_DISPATCH_UNCONFIRMED' } } })
    expect(report).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'restrict'])('stops before editing the created session on %s during creation', async (change) => {
    const { ctx, parent, create, call, rename } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    const abort = new AbortController()
    const original = create.getMockImplementation()!
    create.mockImplementationOnce(async () => {
      const result = await original()
      if (change === 'cancel') abort.abort()
      else parent.session.append('sandbox/mode', { mode: 'read-only' })
      return result
    })
    expect(await call(args, parent, abort.signal)).toMatchObject({ isError: true })
    expect(rename).not.toHaveBeenCalled()
    const child = ctx.agents.get(childId)!
    expect(ctx.sandboxPolicy.overrideOf(child.session)).toBe('workspace-write')
    expect(child.status).toBe('idle')
    expect(child.inbox.nextTurn).toEqual([])
  })

  it('does not deliver after cancellation during title assignment', async () => {
    const { ctx, parent, call, rename } = await setup()
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    const abort = new AbortController()
    rename.mockImplementationOnce(async () => {
      abort.abort()
      return { title: 'Review' }
    })
    expect(await call(args, parent, abort.signal)).toMatchObject({ isError: true })
    const child = ctx.agents.get(childId)!
    expect(child.status).toBe('idle')
    expect(await messages(child)).toEqual([])
  })

  it('accepts a configured watchdog interval while the task runs', async () => {
    const { ctx, parent, call, replies } = await setup({ watchdogIntervalMs: 20 })
    ctx.permissionPresets.set(parent.session, 'danger-full-access')
    expect(await call()).toMatchObject({ isError: false })
    replies.release.resolve(undefined)
    await ctx.agents.get(childId)!.whenIdle()
    await parent.whenIdle()
  })
})
