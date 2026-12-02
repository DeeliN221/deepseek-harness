import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { type ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionStore, { type SessionId, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobOutcome, JobSpec } from '@deepseek-ai/dsh-jobs'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import {
  DEFAULT_OUTPUT_LIMIT_BYTES,
  EVENT_ENVELOPE_OVERHEAD_BYTES,
  SNAPSHOT_FIELD_BUDGET_BYTES,
  boundPersistedOutput,
  encodeJsonBytes,
} from '../src/output-cap.ts'
import { jobCallbackProjectionDefinition } from '../src/callback-projection.ts'
import { ScriptedAdapter } from './scripted-adapter.ts'

const agentOptions = { provider: 'mock', model: 'mock' }
const tick = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('waitFor timed out')
    await tick()
  }
}

function makeProducer(owner: SessionId, label: string, outputLimitBytes?: number) {
  let settle!: (outcome: JobOutcome) => void
  let handle: { append(text: string): void } | undefined
  const spec: JobSpec = {
    kind: 'bash',
    label,
    owner,
    ...outputLimitBytes === undefined ? {} : { outputLimitBytes },
    run: (job) => {
      handle = job
      return {
        cancel() { settle({ status: 'killed' }) },
        done: new Promise<JobOutcome>((resolve) => { settle = resolve }),
      }
    },
  }
  return {
    spec,
    append: (text: string) => { handle?.append(text) },
    settle: (outcome: JobOutcome) => { settle(outcome) },
  }
}

/**
 * Mount the real JSONL persistence, registry, and job tools. `retainBytes`
 * keeps the whole produced stream in the ring so a read really materializes
 * it: the cap, not ring retention, must bound what reaches the Session.
 */
async function mount(
  root: string,
  config: ToolJobs.Config = {},
  retainBytes = 256 * 1024,
): Promise<Context> {
  // Quiet delivery keeps the notice in the next-step inbox: the test claims it
  // through `job_output`, the same path a busy agent takes in production.
  const effective: ToolJobs.Config = Object.assign({ completionDelivery: 'quiet' as const }, config)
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
  await ctx.plugin(LocalJobRegistry, { retainBytes })
  await ctx.plugin(ToolJobs, effective)
  ctx.llm.registerAdapter(['mock'], new ScriptedAdapter([]))
  return ctx
}

let callSeq = 0
function call(ctx: Context, name: string, args: unknown, agent: Agent) {
  return executeToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>(`call-${++callSeq}`),
    name,
    arguments: args,
    agent,
  })
}

function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Every JSONL line of one session, oldest first, with its byte length. */
async function sessionLines(root: string, id: SessionId): Promise<{ lines: string[]; path: string }> {
  const names = await readdir(root, { recursive: true })
  const relative = names.find(name => name.endsWith('.jsonl') && name.includes(`/${id}/`))
  if (relative === undefined) throw new Error(`no JSONL artifact for ${id}`)
  const path = join(root, relative)
  const raw = await readFile(path, 'utf8')
  return { lines: raw.trimEnd().split('\n'), path }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('bounded producer output in a real Session log', () => {
  it('persists 100 MB of producer output inside the 1 MiB ceiling with an explicit marker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-100mb-'))
    const ctx = await mount(root, {}, 128 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-100mb')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'huge stream')
      const jobId = ctx.jobs.start(producer.spec)
      const chunk = 'x'.repeat(1024 * 1024)
      for (let written = 0; written < 100; written += 1) producer.append(chunk)
      producer.settle({ status: 'completed', detail: 'exit code: 0' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))

      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      expect(textOf(result)).not.toMatch(/could not persist output collection/u)
      expect(await ctx.sessions.flush(created.agent.session)).toBe(true)
      const { lines, path } = await sessionLines(root, id)
      const line = lines.find(row => (JSON.parse(row) as { type: string }).type === 'job/callback-collection')
      expect(line).toBeDefined()
      const persisted = (JSON.parse(line!) as { data: { text: string } }).data.text
      expect(Buffer.byteLength(persisted, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(persisted.startsWith('[output truncated:')).toBe(true)
      expect(persisted).toContain('104857600 bytes total')
      expect(persisted).toContain('the omitted bytes are not retrievable from this read')
      expect(persisted).not.toContain('\uFFFD')
      // The Session file itself stays bounded: one capped payload plus small
      // bookkeeping events, never 100 MB.
      const size = (await stat(path)).size
      expect(size).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES + 64 * 1024)
      // The model-facing result is the same bounded payload plus one status line.
      expect(Buffer.byteLength(textOf(result), 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      // The JSON envelope around a text payload is documented, not unbounded.
      expect(Buffer.byteLength(line!, 'utf8') - Buffer.byteLength(JSON.stringify(persisted), 'utf8'))
        .toBeLessThanOrEqual(4_096)
      process.stderr.write(`[output-cap] 100MB: persisted=${Buffer.byteLength(persisted, 'utf8')}B file=${size}B lines=${lines.length}\n`)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('keeps multi-byte text valid and inside a smaller configured ceiling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-multibyte-'))
    const limit = 64 * 1024
    const ctx = await mount(root, { defaultOutputLimitBytes: limit }, 8 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-multibyte')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'multi byte')
      const jobId = ctx.jobs.start(producer.spec)
      const unit = '日本語🙂👨‍👩‍👧‍👦é'
      const full = unit.repeat(Math.ceil((3 * 1024 * 1024) / Buffer.byteLength(unit, 'utf8')))
      producer.append(full)
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const line = lines.find(row => (JSON.parse(row) as { type: string }).type === 'job/callback-collection')
      const persisted = (JSON.parse(line!) as { data: { text: string } }).data.text
      expect(Buffer.byteLength(persisted, 'utf8')).toBeLessThanOrEqual(limit)
      expect(persisted).not.toContain('\uFFFD')
      const body = persisted.slice(persisted.indexOf('\n') + 1)
      expect(full.endsWith(body)).toBe(true)
      expect(persisted.endsWith(body)).toBe(true)
      // A second cap pass is idempotent: no stacked marker and no byte growth.
      expect(boundPersistedOutput(persisted, limit).text).toBe(persisted)
      expect(textOf(result)).toContain('[output truncated:')
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('bounds concurrent collections from two jobs without interleaving markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-concurrent-'))
    const limit = 128 * 1024
    const ctx = await mount(root, { defaultOutputLimitBytes: limit }, 8 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-concurrent')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const jobs = [makeProducer(id, 'first'), makeProducer(id, 'second')].map((producer) => {
        const jobId = ctx.jobs.start(producer.spec)
        producer.append('line\n'.repeat(300_000))
        return { producer, jobId }
      })
      for (const { producer } of jobs) producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().filter(event => event.type === 'job/callback').length === 2)
      const results = await Promise.all(jobs.map(({ jobId }) => call(ctx, 'job_output', { job_id: jobId }, created.agent)))
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const collections = lines
        .map(row => JSON.parse(row) as { type: string; data?: { text?: string } })
        .filter(event => event.type === 'job/callback-collection')
      expect(collections).toHaveLength(2)
      for (const event of collections) {
        const persisted = event.data?.text ?? ''
        expect(Buffer.byteLength(persisted, 'utf8')).toBeLessThanOrEqual(limit)
        expect(persisted.match(/\[output truncated:/gu)).toHaveLength(1)
      }
      for (const result of results) expect(textOf(result)).toContain('[output truncated:')
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('rejects zero, negative, and fractional configured ceilings at load', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-invalid-'))
    try {
      for (const bad of [0, -1, 1.5]) {
        await expect(mount(root, { defaultOutputLimitBytes: bad })).rejects.toThrow()
      }
      const ctx = new Context()
      await expect(Promise.resolve(ToolJobs.apply(ctx, { defaultOutputLimitBytes: 0 })))
        .rejects.toThrow(/positive safe integer|must be/u)
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('rejects an inline notice bound larger than the persisted-output ceiling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-inline-'))
    try {
      await expect(mount(root, { inlineOutputBytes: 4_096, defaultOutputLimitBytes: 1_024 }))
        .rejects.toThrow(/inlineOutputBytes/u)
      // A notice small enough for the ceiling still loads.
      const ctx = await mount(root, { inlineOutputBytes: 512, defaultOutputLimitBytes: 1_024 })
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('rejects a producer cap of zero or negative before registering a job', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-producer-invalid-'))
    const ctx = await mount(root)
    try {
      const id = brandString<SessionId>('output-cap-producer-invalid')
      await ctx.agents.create({ sessionId: id, agentOptions })
      for (const bad of [0, -1, 1.5]) {
        expect(() => ctx.jobs.start(makeProducer(id, 'bad cap', bad).spec)).toThrow(/outputLimitBytes/u)
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('keeps a smaller producer cap authoritative and clamps a larger one to the ceiling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-producer-cap-'))
    const ctx = await mount(root, {}, 8 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-producer-cap')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const small = makeProducer(id, 'small cap', 4_096)
      const smallId = ctx.jobs.start(small.spec)
      small.append('s'.repeat(1024 * 1024))
      small.settle({ status: 'completed' })
      const large = makeProducer(id, 'large cap', 8 * 1024 * 1024)
      const largeId = ctx.jobs.start(large.spec)
      large.append('l'.repeat(3 * 1024 * 1024))
      large.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().filter(event => event.type === 'job/callback').length === 2)
      const warn = vi.spyOn(ctx.logger, 'warn')
      await call(ctx, 'job_output', { job_id: smallId }, created.agent)
      await call(ctx, 'job_output', { job_id: largeId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const byJob = new Map<string, string>()
      for (const row of lines) {
        const event = JSON.parse(row) as { type: string; data?: { jobId?: string; text?: string } }
        if (event.type === 'job/callback-collection') byJob.set(event.data?.jobId ?? '', event.data?.text ?? '')
      }
      expect(Buffer.byteLength(byJob.get(smallId) ?? '', 'utf8')).toBeLessThanOrEqual(4_096)
      expect(byJob.get(smallId)).not.toContain('[output truncated:')
      const clamped = byJob.get(largeId) ?? ''
      expect(Buffer.byteLength(clamped, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(clamped.startsWith('[output truncated:')).toBe(true)
      expect(warn.mock.calls.some(([message]) => String(message).includes('exceeds defaultOutputLimitBytes'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('keeps the marker when a long producer detail fills the status line', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-detail-'))
    const limit = 64 * 1024
    const ctx = await mount(root, { defaultOutputLimitBytes: limit }, 2 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-detail')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'long detail')
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('d'.repeat(1024 * 1024))
      producer.settle({ status: 'failed', detail: 'boom: '.repeat(500) })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      const body = textOf(result)
      expect(body).toContain('[output truncated:')
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(limit)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('returns the persisted capped text after a cold restart instead of the missing raw output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-restart-'))
    const limit = 32 * 1024
    const ctx = await mount(root, { defaultOutputLimitBytes: limit }, 4 * 1024 * 1024)
    const id = brandString<SessionId>('output-cap-restart')
    const coldRoot = await mkdtemp(join(tmpdir(), 'dsh-output-cap-restart-cold-'))
    try {
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'restart')
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('restart-line\n'.repeat(200_000))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const first = await sessionLines(root, id)
      const index = first.lines.findIndex(row => (JSON.parse(row) as { type: string }).type === 'job/callback-collection')
      expect(index).toBeGreaterThan(-1)
      // Cold copy truncated right after the durable collection intent: this is
      // the crash window before the tool result was recorded.
      const { cp, writeFile } = await import('node:fs/promises')
      await cp(root, coldRoot, { recursive: true })
      const relative = first.path.slice(root.length + 1)
      await writeFile(join(coldRoot, relative), `${first.lines.slice(0, index + 1).join('\n')}\n`)
      const reader = await mount(coldRoot, { defaultOutputLimitBytes: limit }, 4 * 1024 * 1024)
      try {
        const resumed = await reader.agents.resume({ resumeSessionId: id, agentOptions })
        const result = await call(reader, 'job_output', { job_id: jobId }, resumed.agent)
        const body = textOf(result)
        expect(body).toContain('[output truncated:')
        expect(body).toContain('the omitted bytes are not retrievable from this read')
        expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(limit)
        const reopened = await reader.sessionPersistence.open(id, 'read')
        const stored = await reopened.read()
        await reopened.close()
        const state = stored.events.reduce(
          (prev, event) => jobCallbackProjectionDefinition.apply(prev, event),
          jobCallbackProjectionDefinition.init(resumed.agent.session.header, brandNumber<SessionLogOffset>(0)),
        )
        expect(Buffer.byteLength(state.callbacks[jobId]?.collection?.text ?? '', 'utf8')).toBeLessThanOrEqual(limit)
      } finally {
        await reader.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(coldRoot, { recursive: true, force: true })
    }
  }, 120_000)
})

/** Every persisted `job/*` line must fit payload ceiling + documented envelope. */
function expectBoundedJobLines(lines: readonly string[]): void {
  const ceiling = DEFAULT_OUTPUT_LIMIT_BYTES + EVENT_ENVELOPE_OVERHEAD_BYTES
  const seen: string[] = []
  for (const row of lines) {
    const type = (JSON.parse(row) as { type: string }).type
    if (!type.startsWith('job/')) continue
    seen.push(type)
    expect(Buffer.byteLength(row, 'utf8'), type).toBeLessThanOrEqual(ceiling)
  }
  expect(seen).toContain('job/settled')
}

describe('bounded snapshot metadata and JSON-encoded ceilings', () => {
  it('bounds every persisted job line for a 100 KB producer label and keeps the raw label readable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-label-'))
    const ctx = await mount(root, {}, 2 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-long-label')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const rawLabel = `bash: ${'L'.repeat(100_000)}`
      const producer = makeProducer(id, rawLabel)
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('line of output\n'.repeat(1_000))
      producer.settle({ status: 'completed', detail: 'exit code: 0' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      expect(textOf(result)).not.toMatch(/could not persist output collection/u)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      expectBoundedJobLines(lines)
      // The registry keeps the producer's raw label readable; only the
      // persisted copies are bounded.
      expect(ctx.jobs.list(id)[0]?.label).toBe(rawLabel)
      const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const snapshot = (JSON.parse(row!) as { data: { job: { label: string } } }).data.job
      expect(snapshot.label).toContain('[truncated:')
      expect(encodeJsonBytes(snapshot.label)).toBeLessThanOrEqual(SNAPSHOT_FIELD_BUDGET_BYTES)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('bounds the settled record when a kill reason is megabytes long', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-kill-'))
    const ctx = await mount(root, {}, 2 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-kill-reason')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'kill reason')
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('output before the kill\n')
      ctx.jobs.kill(jobId, id, 'R'.repeat(2_000_000))
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/settled'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      expectBoundedJobLines(lines)
      const body = textOf(result)
      expect(body).toContain('[status: killed')
      expect(body).toContain('[truncated:')
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      const settled = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/settled')
      const detail = (JSON.parse(settled!) as { data: { detail?: string } }).data.detail ?? ''
      expect(detail).toContain('[truncated:')
      expect(encodeJsonBytes(detail)).toBeLessThanOrEqual(SNAPSHOT_FIELD_BUDGET_BYTES)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('counts JSON escaping: quote- and control-heavy payloads stay inside the encoded ceiling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-escapes-'))
    const ctx = await mount(root, {}, 8 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-escapes')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'escaping payload')
      const jobId = ctx.jobs.start(producer.spec)
      // 900 KB of quotes and 200 KB of control characters: UTF-8 stays under
      // 1 MiB while JSON escaping alone would reach ~6 MiB.
      producer.append('"'.repeat(900_000))
      producer.append('\u0001'.repeat(200_000))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const persisted = (JSON.parse(row!) as { data: { text: string } }).data.text
      // The encoded payload, measured by the JSON encoder itself, is inside
      // the ceiling; the whole line adds only the documented envelope.
      expect(Buffer.byteLength(JSON.stringify(persisted), 'utf8') - 2).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(encodeJsonBytes(persisted)).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(Buffer.byteLength(row!, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES + EVENT_ENVELOPE_OVERHEAD_BYTES)
      expect(persisted).not.toContain('\uFFFD')
      expect(Buffer.byteLength(textOf(result), 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('records structured truncation facts when a tiny producer cap cannot fit a marker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-tiny-'))
    const ctx = await mount(root, {}, 2 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-tiny')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'tiny producer', 8)
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('0123456789abcdef'.repeat(20))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      const value = (result as { value?: { truncation?: { originalBytes: number; keptBytes: number; omittedBytes: number } } }).value
      expect(value?.truncation?.omittedBytes).toBeGreaterThan(0)
      expect(value?.truncation?.keptBytes).toBe(8)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const data = (JSON.parse(row!) as { data: { text: string; truncation?: { omittedBytes: number } } }).data
      // The producer cap cannot carry a readable marker; the durable record
      // still states that bytes were dropped.
      expect(Buffer.byteLength(data.text, 'utf8')).toBeLessThanOrEqual(8)
      expect(data.truncation?.omittedBytes).toBeGreaterThan(0)
      expectBoundedJobLines(lines)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('clamps a small producer cap by the encoded ceiling when the payload escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-cap-escapes-'))
    const producerCap = 512 * 1024
    const ctx = await mount(root, {}, 2 * 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-producer-escapes')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'escaped producer', producerCap)
      const jobId = ctx.jobs.start(producer.spec)
      // 512 KiB of control characters: inside the producer's raw-byte cap, but
      // JSON escaping would expand it to ~3 MiB on disk.
      producer.append('\u0001'.repeat(producerCap))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const data = (JSON.parse(row!) as { data: { text: string; truncation?: { omittedBytes: number } } }).data
      // The producer contract still bounds the raw payload...
      expect(Buffer.byteLength(data.text, 'utf8')).toBeLessThanOrEqual(producerCap)
      // ...and the deployment's encoded ceiling still bounds the record.
      expect(encodeJsonBytes(data.text)).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(Buffer.byteLength(row!, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES + EVENT_ENVELOPE_OVERHEAD_BYTES)
      expect(data.truncation?.omittedBytes).toBeGreaterThan(0)
      expect(encodeJsonBytes(textOf(result))).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      process.stderr.write(`[small-producer-clamp] raw=${Buffer.byteLength(data.text, 'utf8')}B encoded=${encodeJsonBytes(data.text)}B row=${Buffer.byteLength(row!, 'utf8')}B omitted=${data.truncation?.omittedBytes} resultEncoded=${encodeJsonBytes(textOf(result))}B\n`)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('keeps the encoded ceiling for producer caps below, equal to, and above the deployment limit', async () => {
    const cases = [
      { name: 'below', producerCap: 512 * 1024, unit: '\u0001' },
      { name: 'below-quote', producerCap: 512 * 1024, unit: '"' },
      { name: 'equal-control', producerCap: DEFAULT_OUTPUT_LIMIT_BYTES, unit: '\u0001' },
      { name: 'equal-quote', producerCap: DEFAULT_OUTPUT_LIMIT_BYTES, unit: '"' },
      { name: 'above-control', producerCap: 2 * DEFAULT_OUTPUT_LIMIT_BYTES, unit: '\u0001' },
      { name: 'above-quote', producerCap: 2 * DEFAULT_OUTPUT_LIMIT_BYTES, unit: '"' },
    ] as const
    for (const testCase of cases) {
      const root = await mkdtemp(join(tmpdir(), `dsh-output-cap-tier-${testCase.name}-`))
      const ctx = await mount(root, {}, 4 * 1024 * 1024)
      try {
        const id = brandString<SessionId>(`output-cap-tier-${testCase.name}`)
        const created = await ctx.agents.create({ sessionId: id, agentOptions })
        const producer = makeProducer(id, `tier ${testCase.name}`, testCase.producerCap)
        const jobId = ctx.jobs.start(producer.spec)
        // Twice the producer cap so the read really has to drop bytes, with a
        // payload whose JSON escaping is 2x (quote) or 6x (C0 control).
        producer.append(testCase.unit.repeat(testCase.producerCap * 2))
        producer.settle({ status: 'completed' })
        await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
        const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
        await ctx.sessions.flush(created.agent.session)
        const { lines } = await sessionLines(root, id)
        const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
        const data = (JSON.parse(row!) as { data: { text: string; truncation?: { omittedBytes: number } } }).data
        // Deployment ceiling holds for every producer tier, in encoded bytes.
        expect(encodeJsonBytes(data.text), testCase.name).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
        expect(Buffer.byteLength(row!, 'utf8'), testCase.name)
          .toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES + EVENT_ENVELOPE_OVERHEAD_BYTES)
        expect(data.truncation?.omittedBytes ?? 0, testCase.name).toBeGreaterThan(0)
        // The raw producer contract still caps the retained payload's raw bytes.
        expect(Buffer.byteLength(data.text, 'utf8'), testCase.name)
          .toBeLessThanOrEqual(Math.min(testCase.producerCap, DEFAULT_OUTPUT_LIMIT_BYTES))
        expect(encodeJsonBytes(textOf(result)), testCase.name).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      } finally {
        await ctx.fiber.dispose()
        await rm(root, { recursive: true, force: true })
      }
    }
  }, 180_000)

  it('reports the ring produced total separately when a lossy read is already missing bytes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-lossy-'))
    // A small live retention makes the ring drop bytes before the model cursor
    // moves, so the preview this settlement reads is genuinely lossy.
    const ctx = await mount(root, {}, 64 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-lossy')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'lossy stream')
      const jobId = ctx.jobs.start(producer.spec)
      const appended = 2 * 1024 * 1024
      producer.append('y'.repeat(appended))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      const result = await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const { lines } = await sessionLines(root, id)
      const row = lines.find(line => (JSON.parse(line) as { type: string }).type === 'job/callback-collection')
      const data = (JSON.parse(row!) as { data: { truncation?: { originalBytes: number; producedBytes?: number } } }).data
      const facts = data.truncation
      expect(facts).toBeDefined()
      // The ring's cumulative total is reported as produced bytes, apart from
      // the bounded payload's own original size.
      expect(facts?.producedBytes).toBe(appended)
      expect((facts?.producedBytes ?? 0)).toBeGreaterThan(facts?.originalBytes ?? 0)
      // The marker keeps describing the payload this layer bounded.
      const value = (result as { value?: { truncation?: { producedBytes?: number } } }).value
      expect(value?.truncation?.producedBytes).toBe(appended)
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('bounds a job_list result whose labels are escape-heavy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-list-escapes-'))
    const ctx = await mount(root, {}, 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-list-escapes')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      // 2 x 600 KB control-character labels: raw UTF-8 alone is already over
      // the ceiling, and JSON escaping would be six times that.
      for (const index of [1, 2]) {
        const producer = makeProducer(id, `job-${index} ${'\u0001'.repeat(600_000)}`)
        ctx.jobs.start(producer.spec)
      }
      const result = await call(ctx, 'job_list', {}, created.agent)
      const body = textOf(result)
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(encodeJsonBytes(body)).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(body).toContain('[result truncated]')
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)

  it('returns durable truncation facts after a cold reopen', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-facts-'))
    const limit = 32 * 1024
    const ctx = await mount(root, { defaultOutputLimitBytes: limit }, 4 * 1024 * 1024)
    const coldRoot = await mkdtemp(join(tmpdir(), 'dsh-output-cap-facts-cold-'))
    const id = brandString<SessionId>('output-cap-facts')
    try {
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      const producer = makeProducer(id, 'facts restart')
      const jobId = ctx.jobs.start(producer.spec)
      producer.append('restart-line\n'.repeat(200_000))
      producer.settle({ status: 'completed' })
      await waitFor(() => created.agent.session.snapshotEvents().some(event => event.type === 'job/callback'))
      await call(ctx, 'job_output', { job_id: jobId }, created.agent)
      await ctx.sessions.flush(created.agent.session)
      const first = await sessionLines(root, id)
      const index = first.lines.findIndex(row => (JSON.parse(row) as { type: string }).type === 'job/callback-collection')
      expect(index).toBeGreaterThan(-1)
      const { cp, writeFile } = await import('node:fs/promises')
      await cp(root, coldRoot, { recursive: true })
      const relative = first.path.slice(root.length + 1)
      await writeFile(join(coldRoot, relative), `${first.lines.slice(0, index + 1).join('\n')}\n`)
      const reader = await mount(coldRoot, { defaultOutputLimitBytes: limit }, 4 * 1024 * 1024)
      try {
        const resumed = await reader.agents.resume({ resumeSessionId: id, agentOptions })
        const result = await call(reader, 'job_output', { job_id: jobId }, resumed.agent)
        const value = (result as { value?: { truncation?: { omittedBytes: number } } }).value
        expect(value?.truncation?.omittedBytes).toBeGreaterThan(0)
        expect(Buffer.byteLength(textOf(result), 'utf8')).toBeLessThanOrEqual(limit)
      } finally {
        await reader.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
      await rm(coldRoot, { recursive: true, force: true })
    }
  }, 120_000)

  it('bounds a job_list result that a crowd of long labels would otherwise blow up', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-output-cap-list-'))
    const ctx = await mount(root, {}, 1024 * 1024)
    try {
      const id = brandString<SessionId>('output-cap-list')
      const created = await ctx.agents.create({ sessionId: id, agentOptions })
      for (const index of [1, 2]) {
        const producer = makeProducer(id, `job-${index} ${'Q'.repeat(700_000)}`)
        ctx.jobs.start(producer.spec)
      }
      const result = await call(ctx, 'job_list', {}, created.agent)
      const body = textOf(result)
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(DEFAULT_OUTPUT_LIMIT_BYTES)
      expect(body).toContain('[result truncated]')
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  }, 120_000)
})
