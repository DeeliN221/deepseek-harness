import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionStore, { type Session, type SessionId, type SessionLogOffset } from '@deepseek-ai/dsh-session'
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
import { jobCallbackProjectionDefinition } from '../src/callback-projection.ts'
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
  return { spec, settle: (outcome: JobOutcome) => { settle(outcome) } }
}

async function mount(root: string, script: StreamChunk[][], withJobs: boolean, config: ToolJobs.Config = {}): Promise<Context> {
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
    await ctx.plugin(ToolJobs, config)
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
  it.skipIf(process.platform === 'win32')('keeps a durably removed callback withdrawn after SIGKILL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-callback-remove-sigkill-'))
    const marker = join(root, 'ready')
    const repo = fileURLToPath(new URL('../../../../', import.meta.url))
    const childPath = fileURLToPath(new URL('./callback-sigkill-child.ts', import.meta.url))
    const loader = fileURLToPath(import.meta.resolve('tsx'))
    const child = execa(process.execPath, ['--import', loader, childPath, root, marker, 'removed'], {
      cwd: repo, env: { TSX_TSCONFIG_PATH: join(repo, 'tsconfig.json') }, reject: false, stdin: 'ignore', stdout: 'ignore',
    })
    let ctx: Context | undefined
    try {
      const ready = await vi.waitFor(async () => {
        const data = await readFile(marker, 'utf8').catch(() => '')
        if (data.length === 0) throw new Error('waiting for durable removal')
        return JSON.parse(data) as { phase: string; jobId: string }
      }, { interval: 10, timeout: 30_000 })
      expect(ready.phase).toBe('removal-flushed')
      child.kill('SIGKILL')
      const exit = await child
      expect(exit.signal).toBe('SIGKILL')
      ctx = await mount(root, [], true)
      const restored = await ctx.agents.resume({ resumeSessionId: brandString<SessionId>('callback-hard-kill'), agentOptions })
      await tick()
      const events = restored.agent.session.snapshotEvents()
      expect(events.some(event => event.type === 'job/callback' && event.data.jobId === ready.jobId
        && event.data.status === 'canceled' && event.data.reason === 'removed')).toBe(true)
      expect(restored.agent.inbox.nextStep).toHaveLength(0)
      expect(restored.agent.inbox.nextTurn).toHaveLength(0)
      expect(view(restored.agent).notices()).toBe(0)
    } finally {
      child.kill('SIGKILL')
      await child
      await ctx?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)

  it.skipIf(process.platform === 'win32')('recovers a flushed wake after the owner process is SIGKILLed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-callback-sigkill-'))
    const marker = join(root, 'ready')
    const repo = fileURLToPath(new URL('../../../../', import.meta.url))
    const childPath = fileURLToPath(new URL('./callback-sigkill-child.ts', import.meta.url))
    const loader = fileURLToPath(import.meta.resolve('tsx'))
    const child = execa(process.execPath, ['--import', loader, childPath, root, marker], {
      cwd: repo, env: { TSX_TSCONFIG_PATH: join(repo, 'tsconfig.json') }, reject: false, stdin: 'ignore', stdout: 'ignore',
    })
    let ctx: Context | undefined
    try {
      const ready = await vi.waitFor(async () => {
        const data = await readFile(marker, 'utf8').catch(() => '')
        if (data.length === 0) throw new Error('waiting for flushed wake')
        return JSON.parse(data) as { phase: string; jobId: string }
      }, { interval: 10, timeout: 30_000 })
      expect(ready.phase).toBe('wake-flushed')
      child.kill('SIGKILL')
      const exit = await child
      expect(exit.signal).toBe('SIGKILL')
      ctx = await mount(root, [textChunks('after real hard kill')], true)
      const restored = await ctx.agents.resume({ resumeSessionId: brandString<SessionId>('callback-hard-kill'), agentOptions })
      await waitFor(() => view(restored.agent).turnEnds() === 1)
      expect(view(restored.agent).notices()).toBe(1)
      const events = restored.agent.session.snapshotEvents()
      expect(events.filter(event => event.type === 'job/callback-delivered' && event.data.jobId === ready.jobId)).toHaveLength(1)
      expect(JSON.stringify(events)).toContain('durable hard-kill result')
    } finally {
      child.kill('SIGKILL')
      await child
      await ctx?.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)

  it.each(['small', 'large', 'held', 'held-confirmed'] as const)('recovers a real flushed %s output prefix', async (size) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-precommit-'))
    const coldRoot = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-precommit-cold-'))
    const id = brandString<SessionId>('callback-before-settle')
    const first = await mount(root, [textChunks('original delivery')], true)
    let second: Context | undefined
    try {
      const handle = await first.agents.create({ sessionId: id, agentOptions })
      const p = makeProducer(id, 'prefix crash')
      const start = p.spec.run.bind(p.spec)
      if (size !== 'small') p.spec.run = (job) => { job.append('x'.repeat(size === 'large' ? 3000 : 1000)); return start(job) }
      if (size === 'held' || size === 'held-confirmed') p.spec.outputLimitBytes = 140
      const jobId = first.jobs.start(p.spec)
      p.settle({ status: 'completed', result: 'preserved result' })
      await waitFor(() => view(handle.agent).turnEnds() === 1)
      expect(await first.sessions.flush(handle.agent.session)).toBe(true)
      const names = await readdir(root, { recursive: true })
      const relative = names.find(name => name.endsWith('.jsonl') && name.includes(`/${id}/`))
      expect(relative).toBeDefined()
      const lines = (await readFile(join(root, relative!), 'utf8')).trimEnd().split('\n')
      const index = lines.findIndex(line => (JSON.parse(line) as { type: string }).type === 'job/callback')
      const settled = lines.findIndex(line => (JSON.parse(line) as { type: string }).type === 'job/settled')
      expect(index).toBeGreaterThan(0)
      expect(settled).toBeGreaterThan(index)
      const receipt = lines.findIndex(line => (JSON.parse(line) as { type: string }).type === 'job/callback-delivered')
      if (size === 'held-confirmed') expect(receipt).toBeGreaterThan(settled)
      const end = size === 'held-confirmed' ? receipt : index
      const prefix = `${lines.slice(0, end + 1).join('\n')}\n`
      await handle.dispose()
      await first.fiber.dispose()
      await cp(root, coldRoot, { recursive: true })
      await writeFile(join(coldRoot, relative!), prefix)
      second = await mount(coldRoot, [textChunks('recovered delivery')], true)
      const restored = await second.agents.resume({ resumeSessionId: id, agentOptions })
      await waitFor(() => view(restored.agent).turnEnds() === 1)
      const notices = restored.agent.session.snapshotEvents().filter(event => event.type === 'user/message'
        && event.data.source.kind === 'tool-jobs' && event.data.source.jobId === jobId)
      expect(notices).toHaveLength(1)
      if (size === 'small') expect(JSON.stringify(notices[0])).toContain('preserved result')
      else if (size === 'large') {
        expect(JSON.stringify(notices[0])).toContain('output is unavailable after restart')
        expect(JSON.stringify(notices[0])).not.toContain('Read its output with job_output')
      } else {
        expect(JSON.stringify(notices[0])).toContain('job_output')
        const result = await executeToolFixture(second, {
          signal: new AbortController().signal, callId: brandString<ToolCallId>('held-cold-read'),
          name: 'job_output', arguments: { job_id: jobId, wait: true }, agent: restored.agent,
        })
        const output = result.content.filter(block => block.type === 'text').map(block => block.text).join('')
        expect(output).toContain('x'.repeat(10))
        expect(Buffer.byteLength(output)).toBeLessThanOrEqual(140)
        const again = await executeToolFixture(second, {
          signal: new AbortController().signal, callId: brandString<ToolCallId>('held-cold-repeat'),
          name: 'job_output', arguments: { job_id: jobId }, agent: restored.agent,
        })
        expect(again.isError).toBe(true)
      }
    } finally {
      await second?.fiber.dispose()
      await first.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(coldRoot, { recursive: true, force: true })
    }
  })

  it('commits collection only on the matching real AgentLoop tool result', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-collection-real-result-'))
    const id = brandString<SessionId>('collection-real-result')
    const script: StreamChunk[][] = []
    const ctx = await mount(root, script, true, { completionDelivery: 'quiet' })
    try {
      const handle = await ctx.agents.create({ sessionId: id, agentOptions })
      const p = makeProducer(id)
      p.spec.outputLimitBytes = 140
      const start = p.spec.run.bind(p.spec)
      p.spec.run = (job) => { job.append('x'.repeat(1000)); return start(job) }
      const jobId = ctx.jobs.start(p.spec)
      p.settle({ status: 'completed', result: 'result through agent loop' })
      await waitFor(() => handle.agent.session.snapshotEvents().some(event => event.type === 'job/callback-delivered'))
      const callId = brandString<ToolCallId>('collection-real-call')
      const args = JSON.stringify({ job_id: jobId })
      script.push([
        { type: 'block-start', index: 0, blockType: 'tool-call' },
        { type: 'tool-call-delta', index: 0, id: callId, name: 'job_output', argumentsDelta: args },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'job_output', arguments: args } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ], textChunks('done'))
      handle.agent.send(createUserMessage({ content: [{ type: 'text', text: 'read it' }], source: { kind: 'user' } }), 'next-turn', true)
      await waitFor(() => handle.agent.session.snapshotEvents().some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId))
      const events = handle.agent.session.snapshotEvents()
      expect(events.some(event => event.type === 'job/callback-collection' && event.data.callId === callId)).toBe(true)
      expect(events.some(event => event.type === 'tool/result' && event.data.message.toolCallId === callId && !event.data.message.isError)).toBe(true)
      const projection = await ctx.sessionProjections.register(jobCallbackProjectionDefinition)
      expect(projection.stateOf(handle.agent.session).callbacks[jobId]).toMatchObject({ status: 'canceled', reason: 'collected' })
      expect(projection.stateOf(handle.agent.session).callbacks[jobId]?.collection).toBeUndefined()
      expect(await ctx.sessions.flush(handle.agent.session)).toBe(true)
      const names = await readdir(root, { recursive: true })
      const relative = names.find(name => name.endsWith('.jsonl') && name.includes(`/${id}/`))
      expect(relative).toBeDefined()
      const lines = (await readFile(join(root, relative!), 'utf8')).trimEnd().split('\n')
      const index = lines.findIndex(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const receipt = lines.findIndex((line) => {
        const event = JSON.parse(line) as { type: string; data?: { message?: { toolCallId?: string; isError?: boolean } } }
        return event.type === 'tool/result' && event.data?.message?.toolCallId === callId && event.data.message.isError === false
      })
      expect(receipt).toBeGreaterThan(index)
      for (const [end, expected] of [[index, 'delivered'], [receipt, 'canceled']] as const) {
        const cold = await mkdtemp(join(tmpdir(), 'dsh-collection-result-prefix-'))
        try {
          await cp(root, cold, { recursive: true })
          await writeFile(join(cold, relative!), `${lines.slice(0, end + 1).join('\n')}\n`)
          const reader = await mount(cold, [], false)
          try {
            const reopened = await reader.sessionPersistence.open(id, 'read')
            const stored = await reopened.read()
            await reopened.close()
            const state = stored.events.reduce(
              (prev, event) => jobCallbackProjectionDefinition.apply(prev, event),
              jobCallbackProjectionDefinition.init(handle.agent.session.header, brandString<SessionLogOffset>(0)),
            )
            expect(state.callbacks[jobId]?.status).toBe(expected)
            expect(state.callbacks[jobId]?.collection !== undefined).toBe(expected === 'delivered')
          } finally { await reader.fiber.dispose() }
        } finally { await rm(cold, { recursive: true, force: true }) }
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('recovers held output after collection flush reports failure even if bytes reached disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-collection-flush-failure-'))
    const coldRoot = await mkdtemp(join(tmpdir(), 'dsh-collection-flush-cold-'))
    const id = brandString<SessionId>('collection-failure-cold')
    const first = await mount(root, [], true, { completionDelivery: 'quiet' })
    let second: Context | undefined
    try {
      const handle = await first.agents.create({ sessionId: id, agentOptions })
      const p = makeProducer(id)
      const start = p.spec.run.bind(p.spec)
      p.spec.run = (job) => { job.append('x'.repeat(1000)); return start(job) }
      p.spec.outputLimitBytes = 140
      const jobId = first.jobs.start(p.spec)
      p.settle({ status: 'completed', result: 'held result' })
      await waitFor(() => handle.agent.session.snapshotEvents().some(event => event.type === 'job/callback-delivered'))
      const flush = first.sessions.flush.bind(first.sessions)
      const spy = vi.spyOn(first.sessions, 'flush').mockImplementation(async (session) => { await flush(session); return false })
      const failed = await executeToolFixture(first, {
        signal: new AbortController().signal, callId: brandString<ToolCallId>('held-failed-flush'),
        name: 'job_output', arguments: { job_id: jobId }, agent: handle.agent,
      })
      expect(failed.isError).toBe(true)
      const collection = handle.agent.session.snapshotEvents().find(event => event.type === 'job/callback-collection')
      expect(collection?.type).toBe('job/callback-collection')
      if (collection?.type === 'job/callback-collection') expect(Buffer.byteLength(collection.data.text)).toBeLessThanOrEqual(140)
      const names = await readdir(root, { recursive: true })
      const relative = names.find(name => name.endsWith('.jsonl') && name.includes(`/${id}/`))
      expect(relative).toBeDefined()
      const prefix = await readFile(join(root, relative!), 'utf8')
      spy.mockRestore()
      await handle.dispose()
      await first.fiber.dispose()
      await cp(root, coldRoot, { recursive: true })
      await writeFile(join(coldRoot, relative!), prefix)
      second = await mount(coldRoot, [], true, { completionDelivery: 'quiet' })
      const resumed = await second.agents.resume({ resumeSessionId: id, agentOptions })
      const retry = await executeToolFixture(second, {
        signal: new AbortController().signal, callId: brandString<ToolCallId>('held-after-failed-flush'),
        name: 'job_output', arguments: { job_id: jobId }, agent: resumed.agent,
      })
      expect(retry.isError).toBe(false)
      expect(JSON.stringify(retry.content)).toContain('x'.repeat(10))
    } finally {
      await second?.fiber.dispose()
      await first.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(coldRoot, { recursive: true, force: true })
    }
  })

  it('reopens a durable preparation failure marker before its settlement', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-tool-jobs-prepare-failure-'))
    const id = brandString<SessionId>('prepare-failure-cold')
    const first = await mount(root, [], true)
    let second: Context | undefined
    try {
      const handle = await first.agents.create({ sessionId: id, agentOptions })
      const session = handle.agent.session
      const original = session.append.bind(session)
      const spy = vi.spyOn(session, 'append').mockImplementation(((type: Parameters<Session['append']>[0], data: Parameters<Session['append']>[1]) => {
        if (type === 'job/callback') throw new Error('injected prepare failure')
        return original(type, data)
      }) as Session['append'])
      const p = makeProducer(id)
      const jobId = first.jobs.start(p.spec)
      p.settle({ status: 'completed', result: 'not consumed' })
      await waitFor(() => session.snapshotEvents().some(event => event.type === 'job/settled' && event.data.jobId === jobId))
      expect(first.jobs.read(jobId, id).result).toBe('not consumed')
      expect(await first.sessions.flush(session)).toBe(true)
      spy.mockRestore()
      await handle.dispose()
      await first.fiber.dispose()
      second = await mount(root, [], false)
      const reader = await second.sessionPersistence.open(id, 'read')
      try {
        const stored = await reader.read()
        const marker = stored.events.findIndex(event => event.type === 'job/callback-preparation-failed' && event.data.jobId === jobId)
        const settled = stored.events.findIndex(event => event.type === 'job/settled' && event.data.jobId === jobId)
        expect(marker).toBeGreaterThanOrEqual(0)
        expect(settled).toBeGreaterThan(marker)
      } finally { await reader.close() }
      const projection = await second.sessionProjections.register(jobCallbackProjectionDefinition)
      const resumed = await second.agents.resume({ resumeSessionId: id, agentOptions })
      expect(projection.stateOf(resumed.agent.session).preparationFailures).toContain(jobId)
    } finally {
      await second?.fiber.dispose()
      await first.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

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
    // oxlint-disable-next-line typescript/unbound-method -- invoked explicitly with the original receiver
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

      const retry = () => { emitAgentEvent(ctx, agent, 'agent/inbox/inserted', { message: notice }) }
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
      // oxlint-disable-next-line typescript/unbound-method -- invoked explicitly with the original receiver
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

  it.each(['intent', 'inbox', 'consumed', 'confirmed', 'unavailable', 'unavailable-inbox', 'unavailable-confirmed'] as const)(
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
          content: [{ type: 'text', text: kind.startsWith('unavailable') ? 'Read its output with job_output' : `notice ${kind}` }],
          source: { kind: 'tool-jobs', form: 'notice', summary: 'done', jobId },
        })
        handle.agent.session.append('job/callback', {
          jobId,
          owner: id,
          status: 'pending',
          message,
          deliveryMode: 'followup',
          inline: !kind.startsWith('unavailable'),
          createdAt: Date.now(),
        })
        if (kind === 'inbox' || kind === 'confirmed' || kind === 'unavailable-inbox' || kind === 'unavailable-confirmed') {
          handle.agent.send(message, 'next-turn', false)
        }
        if (kind === 'consumed') handle.agent.session.append('user/message', message, { surfaceOp: 'append' })
        if (kind === 'confirmed' || kind === 'unavailable-confirmed') {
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
          expect(v.inserts(message.id)).toBe(kind === 'unavailable-inbox' || kind === 'unavailable-confirmed' ? 2 : 1)
        }
        expect(v.notices(message.id)).toBe(1)
        if (kind.startsWith('unavailable')) {
          const restoredNotice = restored.agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === message.id)
          expect(JSON.stringify(restoredNotice)).toContain('output is unavailable after restart')
          expect(JSON.stringify(restoredNotice)).not.toContain('Read its output with job_output')
        }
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
