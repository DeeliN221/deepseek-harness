import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { emitAgentEvent, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobId, JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import type {} from '../src/callback-projection.ts'
import { ScriptedAdapter } from './scripted-adapter.ts'

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))
const agentOptions = { provider: 'mock', model: 'mock' }

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await tick()
  }
}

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
  return { spec, settle: (outcome: JobOutcome) => settle(outcome) }
}

async function mount(root: string, script: StreamChunk[][], withJobs: boolean): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (withJobs) {
    await ctx.plugin(LocalJobRegistry)
    await ctx.plugin(ToolJobs)
  }
  ctx.llm.registerAdapter(['mock'], new ScriptedAdapter(script))
  return ctx
}

async function persistedText(root: string): Promise<string> {
  const names = await readdir(root, { recursive: true })
  const files = names.filter(name => name.endsWith('.jsonl'))
  return (await Promise.all(files.map(name => readFile(join(root, name), 'utf8')))).join('\n')
}

const count = (text: string, needle: string): number => text.split(needle).length - 1

function view(agent: Agent) {
  const events = () => agent.session.snapshotEvents()
  return {
    turnStarts: () => events().filter(e => e.type === 'turn/start').length,
    turnEnds: () => events().filter(e => e.type === 'turn/end').length,
    receipts: () => events().filter(e => e.type === 'job/callback-delivered').length,
    notices: (id?: string) => events().filter(e => e.type === 'user/message' && e.data.source.kind === 'tool-jobs' && (id === undefined || e.data.id === id)).length,
    humans: () => events().filter(e => e.type === 'user/message' && e.data.source.kind === 'user').length,
    inserts: (id: string) => events().filter(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === id)).length,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('real Native AgentLoop with JSONL persistence', () => {
  it('removes an inherited parent-owned callback from a real fork inbox', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-fork-'))
    const ctx = await mount(root, [textChunks('parent completed')], true)
    try {
      const parent = await ctx.agents.create({ sessionId: brandString<SessionId>('fork-owner'), agentOptions })
      const jobId = brandString<JobId>('parent-owned-job')
      const message = createUserMessage({
        content: [{ type: 'text', text: 'parent completion' }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId },
      })
      parent.agent.session.append('job/callback', {
        jobId, owner: parent.agent.id, status: 'pending', message,
        deliveryMode: 'followup', inline: false, createdAt: Date.now(),
      })
      parent.agent.send(message, 'next-turn', false)
      const seed = parent.agent.session.snapshotEvents()
      const child = await ctx.agents.create({
        sessionId: brandString<SessionId>('ordinary-fork-child'), seed,
        inheritedEventCount: parent.agent.session.seq, meta: { isSeeded: true, parentSession: parent.agent.id }, agentOptions,
      })
      expect(child.agent.inbox.nextTurn.some(item => item.id === message.id)).toBe(false)
      expect(child.agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
        && event.data.outcome === 'canceled')).toBe(true)
      expect(child.agent.session.snapshotEvents().some(event => event.type === 'job/callback-delivered'
        && event.data.owner === child.agent.id)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves the three-wake budget on a cold JSONL resume', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-budget-'))
    const id = brandString<SessionId>('budget-cold')
    const first = await mount(root, [], true)
    let second: Context | undefined
    try {
      const handle = await first.agents.create({ sessionId: id, agentOptions })
      for (let i = 0; i < 3; i++) {
        const jobId = brandString<JobId>(`old-${i}`)
        const message = createUserMessage({ content: [{ type: 'text', text: 'old' }], source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId } })
        handle.agent.session.append('job/callback-wake', { jobId, owner: id, messageId: message.id })
      }
      expect(await first.sessions.flush(handle.agent.session)).toBe(true)
      await handle.dispose()
      await first.fiber.dispose()
      second = await mount(root, [], true)
      const restored = await second.agents.resume({ resumeSessionId: id, agentOptions })
      const p = makeProducer(id, 'budget fourth')
      second.jobs.start(p.spec)
      p.settle({ status: 'completed' })
      await waitFor(() => restored.agent.inbox.nextStep.length === 1)
      expect(view(restored.agent).turnStarts()).toBe(0)
      expect(restored.agent.session.snapshotEvents().filter(e => e.type === 'job/callback-wake')).toHaveLength(3)
    } finally {
      await second?.fiber.dispose()
      await first.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('never wakes an idle owner on false or throwing flush, then wakes once after real durable confirmation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-native-'))
    const ctx = await mount(root, [textChunks('woken')], true)
    let mode: 'false' | 'throw' | 'real' = 'false'
    let attempts = 0
    const realFlush = SessionStore.prototype.flush
    vi.spyOn(SessionStore.prototype, 'flush').mockImplementation(async function (this: SessionStore, session: Session) {
      attempts += 1
      if (mode === 'false') return false
      if (mode === 'throw') throw new Error('injected flush failure')
      return realFlush.call(this, session)
    })
    try {
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('native-flush-fault'), agentOptions })
      const agent = handle.agent
      const v = view(agent)
      const p = makeProducer(agent.id)
      ctx.jobs.start(p.spec)
      p.settle({ status: 'completed', detail: 'exit code: 0' })
      await waitFor(() => attempts >= 1)
      await tick()
      expect(agent.inbox.nextTurn).toHaveLength(1)
      const notice = agent.inbox.nextTurn[0]!
      expect(v.turnStarts()).toBe(0)
      expect(v.receipts()).toBe(0)

      const retry = () => emitAgentEvent(ctx, agent, 'agent/inbox/inserted', { message: notice })
      mode = 'throw'
      const beforeThrow = attempts
      retry()
      await waitFor(() => attempts > beforeThrow)
      await tick()
      expect(v.turnStarts()).toBe(0)
      expect(v.receipts()).toBe(0)

      mode = 'real'
      retry()
      await waitFor(() => v.receipts() === 1 && v.turnEnds() === 1)
      await agent.whenIdle()
      expect(v.turnStarts()).toBe(1)
      expect(v.notices(notice.id)).toBe(1)
      expect(v.inserts(notice.id)).toBe(1)
      expect(v.humans()).toBe(0)
      await ctx.sessions.flush(agent.session)
      expect(count(await persistedText(root), 'job/callback-delivered')).toBe(1)
      await handle.dispose()
    } finally {
      vi.restoreAllMocks()
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps the same message id when send throws after the durable splice', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-native-'))
    const ctx = await mount(root, [textChunks('woken')], true)
    try {
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('native-post-splice'), agentOptions })
      const agent = handle.agent
      const v = view(agent)
      const original = agent.send.bind(agent)
      const send = vi.spyOn(agent, 'send').mockImplementationOnce((message, target, wakeup) => {
        original(message, target, wakeup)
        throw new Error('post-splice failure')
      })
      const p = makeProducer(agent.id)
      ctx.jobs.start(p.spec)
      p.settle({ status: 'completed', detail: 'exit code: 0' })
      await waitFor(() => v.receipts() === 1 && v.turnEnds() === 1)
      await agent.whenIdle()
      expect(send).toHaveBeenCalledTimes(1)
      const id = send.mock.calls[0]![0].id
      expect(v.inserts(id)).toBe(1)
      expect(v.notices(id)).toBe(1)
      expect(v.turnStarts()).toBe(1)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers the actual next-turn lane after an inject intent changes lane and its first flush fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-lane-'))
    const ctxA = await mount(root, [], false)
    let ctxB: Context | undefined
    let writerClosed = false
    try {
      const id = brandString<SessionId>('resume-lane-change')
      const jobId = brandString<JobId>('job-lane-change')
      const handle = await ctxA.agents.create({ sessionId: id, agentOptions })
      const message = createUserMessage({
        content: [{ type: 'text', text: 'notice after lane change' }],
        source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId },
      })
      handle.agent.session.append('job/callback', {
        jobId, owner: id, status: 'pending', message,
        deliveryMode: 'inject', inline: true, createdAt: Date.now(),
      })
      expect(await ctxA.sessions.flush(handle.agent.session)).toBe(true)
      await handle.dispose()
      await ctxA.fiber.dispose()
      writerClosed = true
      ctxB = await mount(root, [textChunks('recovered lane')], true)
      let failFirst = true
      const realFlush = SessionStore.prototype.flush
      vi.spyOn(SessionStore.prototype, 'flush').mockImplementation(async function (this: SessionStore, session: Session) {
        if (session.id === id && failFirst) {
          failFirst = false
          return false
        }
        return realFlush.call(this, session)
      })
      const restored = await ctxB.agents.resume({ resumeSessionId: id, agentOptions })
      const v = view(restored.agent)
      expect(restored.agent.inbox.nextTurn).toHaveLength(1)
      expect(v.turnStarts()).toBe(0)
      expect(v.receipts()).toBe(0)
      emitAgentEvent(ctxB, restored.agent, 'agent/inbox/inserted', { message })
      await waitFor(() => v.receipts() === 1)
      const receipt = restored.agent.session.snapshotEvents().find(event => event.type === 'job/callback-delivered')
      expect(receipt).toMatchObject({ data: { deliveryMode: 'followup' } })
      await waitFor(() => v.turnEnds() === 1)
      expect(v.inserts(message.id)).toBe(1)
      expect(v.notices(message.id)).toBe(1)
      expect(v.turnStarts()).toBe(1)
      expect(v.humans()).toBe(0)
    } finally {
      await ctxB?.fiber.dispose()
      if (!writerClosed) await ctxA.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['intent', 'inbox', 'consumed', 'confirmed'] as const)(
    'recovers the %s durable prefix on real resume without another message',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-native-'))
      const coldRoot = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-cold-'))
      const ctxA = await mount(root, [], false)
      let ctxB: Context | undefined
      let writerClosed = false
      try {
        const id = brandString<SessionId>(`resume-${kind}`)
        const handle = await ctxA.agents.create({ sessionId: id, agentOptions })
        const jobId = brandString<JobId>(`job-${kind}`)
        const message = createUserMessage({
          content: [{ type: 'text', text: `notice ${kind}` }],
          source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId },
        })
        handle.agent.session.append('job/callback', {
          jobId,
          owner: id,
          status: 'pending',
          message,
          deliveryMode: 'followup',
          inline: true,
          createdAt: Date.now(),
        })
        if (kind === 'inbox' || kind === 'confirmed') handle.agent.send(message, 'next-turn', false)
        if (kind === 'consumed') handle.agent.session.append('user/message', message, { surfaceOp: 'append' })
        if (kind === 'confirmed') {
          handle.agent.session.append('job/callback-delivered', {
            jobId,
            owner: id,
            messageId: message.id,
            deliveryMode: 'followup',
            deliveredAt: Date.now(),
          })
        }
        expect(await ctxA.sessions.flush(handle.agent.session)).toBe(true)
        const names = await readdir(root, { recursive: true })
        const relative = names.find(name => name.endsWith('.jsonl') && name.includes(`/${id}/`))
        expect(relative).toBeDefined()
        const prefix = await readFile(join(root, relative!))
        await handle.dispose()
        await ctxA.fiber.dispose()
        writerClosed = true

        // Normal disposal cancels parked input. Reopen the actual flushed prefix
        // captured before that cancellation; this does not simulate a process kill.
        await cp(root, coldRoot, { recursive: true })
        await writeFile(join(coldRoot, relative!), prefix)
        ctxB = await mount(coldRoot, kind === 'consumed' ? [] : [textChunks('recovered')], true)
        const restored = await ctxB.agents.resume({ resumeSessionId: id, agentOptions })
        const v = view(restored.agent)
        if (kind === 'consumed') {
          expect(v.turnStarts()).toBe(0)
          expect(v.receipts()).toBe(1)
          expect(v.inserts(message.id)).toBe(0)
        } else {
          await waitFor(() => v.turnEnds() === 1)
          expect(v.turnStarts()).toBe(1)
          expect(v.receipts()).toBe(1)
          expect(v.inserts(message.id)).toBe(1)
        }
        expect(v.notices(message.id)).toBe(1)
        expect(v.humans()).toBe(0)
      } finally {
        await ctxB?.fiber.dispose()
        if (!writerClosed) await ctxA.fiber.dispose()
        await rm(root, { recursive: true, force: true })
        await rm(coldRoot, { recursive: true, force: true })
      }
    },
    10_000,
  )
})
