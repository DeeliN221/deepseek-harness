import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService, provideWorkingDirectoryFixture, unsupportedModel, unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { ShellExecutor, type ShellExecRequest, type ShellExecSpec, type ShellExecution } from '@deepseek-ai/dsh-shell'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import * as ToolBash from '../src/index.ts'
import { executionAttemptsDefinition, executionFingerprint } from '../src/execution-attempts.ts'

const empty = { readFrom: (fromByte: number) => ({ text: '', nextOffset: fromByte, lossy: false }) }

class ControlledShell extends ShellExecutor {
  readonly started = Promise.withResolvers<undefined>()
  readonly releases: Array<() => void> = []
  holdResources = false

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      ...request, workdir: request.workdir ?? '/workspace', timeoutMs: request.timeoutMs ?? 100,
      stdoutMaxBytes: 1024, sandboxPolicy: request.sandboxPolicy, onExpiry: request.onExpiry ?? 'kill',
    }
  }

  execute(spec: ShellExecSpec): Promise<ShellExecution> {
    const exited = Promise.withResolvers<undefined>()
    const resources = Promise.withResolvers<undefined>()
    const release = (): void => { resources.resolve(undefined) }
    this.releases.push(release)
    if (!this.holdResources) release()
    const stop = (): boolean => {
      proc.status = 'killed'
      proc.signal = 'SIGTERM'
      exited.resolve(undefined)
      return true
    }
    const proc: ShellExecution = {
      status: 'running', exitCode: null, signal: null, done: exited.promise,
      waitForExit: async () => { await exited.promise; await resources.promise },
      observed: { stdout: { readFrom: fromByte => ({ text: 'partial\n'.slice(fromByte), nextOffset: 8, lossy: false }) }, stderr: empty },
      readOutput: () => ({ delta: '', lossy: false }),
      kill: stop,
      result: async () => {
        await exited.promise
        return { exitCode: null, signal: proc.signal, timedOut: false, aborted: true, timeoutMs: spec.timeoutMs, stdout: { text: 'partial\n', truncated: false }, stderr: { text: '', truncated: false } }
      },
    }
    spec.signal?.addEventListener('abort', stop, { once: true })
    this.started.resolve(undefined)
    return Promise.resolve(proc)
  }
}

let ordinal = 0
async function setup(config?: ToolBash.Config) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry, { stopConfirmationTimeoutMs: 20 })
  await ctx.plugin(ToolJobs, { autoDelivery: false })
  await ctx.plugin(ShellEnv)
  await ctx.plugin(ControlledShell)
  await ctx.plugin(ToolBash, config ?? { scanExecutionTimeoutMs: 1000 })
  const shell = ctx.shell as ControlledShell
  onTestFinished(async () => {
    for (const release of shell.releases) release()
    await ctx.fiber.dispose()
    vi.useRealTimers()
  })
  vi.useFakeTimers()
  const call = (command = 'grep needle .', extra: Record<string, unknown> = {}, agent?: Agent) => executeToolFixture(ctx, {
    name: 'bash', callId: brandString<ToolCallId>(`timeout-call-${++ordinal}`), signal: new AbortController().signal,
    arguments: { command, description: 'Exercise bounded command execution', ...extra }, ...agent === undefined ? {} : { agent },
  })
  const owner = async (): Promise<Agent> => {
    const scope = ctx.plugin(() => {})
    const id = brandString<SessionId>(`timeout-owner-${++ordinal}`)
    const session = await createLiveSession(ctx, { id })
    const agent = { id, session, options: {}, model: unsupportedModel(), inbox: unsupportedInbox(), status: 'idle' as const,
      ctx: scope.ctx, inject: () => {}, send: () => {}, followup: () => {},
      steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }), cancel: () => {},
      runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    } satisfies Agent
    await ctx.agents.register(agent)
    return agent
  }
  return { ctx, shell, call, owner }
}

function body(value: { content: { type: string; text?: string }[] }): string {
  return value.content.map(block => block.text ?? '').join('')
}

describe('independent Bash execution deadlines', () => {
  it('promotes the same job without resetting the total execution deadline', async () => {
    const { ctx, shell, call } = await setup()
    const pending = call()
    await shell.started.promise
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(100)
    expect(body(await pending)).toContain(`moved to background job ${id}`)
    await vi.advanceTimersByTimeAsync(899)
    expect(ctx.jobs.get(id).status).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', executionTimeout: { timeoutMs: 1000, stopConfirmed: true } })
  })

  it('gives explicit background work the same finite budget and retains partial output', async () => {
    const { ctx, call } = await setup()
    const result = await call(undefined, { run_in_background: true })
    expect(result.isError).toBe(false)
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(1000)
    expect(ctx.jobs.get(id).executionTimeout).toEqual({ timeoutMs: 1000, stopConfirmed: true })
    expect(ctx.jobs.read(id).chunks.map(chunk => chunk.text).join('')).toContain('partial')
  })

  it('reports execution expiry while the foreground waiter is still attached', async () => {
    const { call, shell } = await setup({ executionTimeoutMs: 100 })
    const pending = call(undefined, { timeoutMs: 500 })
    await shell.started.promise
    await vi.advanceTimersByTimeAsync(100)
    const result = await pending
    expect(body(result)).toContain('[timed out after 100ms]')
    expect(body(result)).toContain('do not repeat the same command unchanged')
    expect(result.isError).toBe(false)
  })

  it('retains stopping capacity until the managed range exits, not merely the direct command', async () => {
    const { ctx, shell, call } = await setup({ executionTimeoutMs: 100 })
    shell.holdResources = true
    await call(undefined, { run_in_background: true })
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(120)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'stopping', executionTimeout: { stopConfirmed: false } })
    shell.releases[0]!()
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', executionTimeout: { stopConfirmed: true } })
  })

  it('cancels preparation when the total execution budget expires', async () => {
    const { ctx, shell, call } = await setup({ executionTimeoutMs: 100 })
    let preparationSignal: AbortSignal | undefined
    vi.spyOn(shell, 'execute').mockImplementation(spec => new Promise((_resolve, reject) => {
      preparationSignal = spec.signal
      spec.signal?.addEventListener('abort', () => { reject(new Error('preparation canceled')) }, { once: true })
    }))
    await call(undefined, { run_in_background: true })
    await vi.advanceTimersByTimeAsync(100)
    expect(preparationSignal?.aborted).toBe(true)
    expect(ctx.jobs.list()[0]).toMatchObject({ status: 'killed', executionTimeout: { stopConfirmed: true } })
  })

  it('refuses an unchanged timed-out command even when description and wait options change', async () => {
    const { ctx, call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    await call(undefined, { run_in_background: true }, agent)
    await vi.advanceTimersByTimeAsync(100)
    const repeated = await call('  grep needle .  ', { run_in_background: true, description: 'Another description', timeoutMs: 999 }, agent)
    expect(repeated).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RETRY_LIMIT' } } })
    expect(ctx.jobs.list(agent.id)).toHaveLength(1)
    const changed = await call('grep needle ./src', { run_in_background: true }, agent)
    expect(changed.isError).toBe(false)
  })

  it('bounds strategy changes and resets recovery counts only on actual user input', async () => {
    const { call, owner } = await setup({ executionTimeoutMs: 100, maxTimeoutsPerRequest: 2 })
    const agent = await owner()
    for (const command of ['grep first .', 'grep second ./src']) {
      await call(command, { run_in_background: true }, agent)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(await call('grep third ./lib', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RECOVERY_LIMIT' } } })
    agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue with a new bounded attempt.' }] }), { surfaceOp: 'append' })
    expect((await call('grep first .', { run_in_background: true }, agent)).isError).toBe(false)
  })

  it('keeps unconfirmed prior resources fenced even after a new user message', async () => {
    const { shell, call, owner } = await setup({ executionTimeoutMs: 100 })
    shell.holdResources = true
    const agent = await owner()
    await call(undefined, { run_in_background: true }, agent)
    await vi.advanceTimersByTimeAsync(120)
    agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }), { surfaceOp: 'append' })
    expect(await call('grep alternate ./src', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_STOP_UNCONFIRMED' } } })
  })

  it('fences durable unknown resources before execution expiry', async () => {
    const { ctx, call, owner } = await setup()
    const agent = await owner()
    await call(undefined, { run_in_background: true }, agent)
    const job = ctx.jobs.list(agent.id)[0]!
    agent.session.append('job/resources-unconfirmed', {
      jobId: job.id, owner: agent.id, kind: job.kind, label: job.label, startedAt: job.startedAt,
      detail: 'the remote connection ended before confirming resource release',
    })
    expect(job.executionTimeout).toBeUndefined()
    expect(await call('grep another ./src', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_STOP_UNCONFIRMED' } } })
    const events = agent.session.snapshotEvents()
    const full = events.reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(full.jobs[job.id]).toMatchObject({ unconfirmed: true, timedOut: false })
    expect(full.total).toBe(0)
  })

  it('counts a target-confirmed timeout before the host execution timer fires', async () => {
    const { ctx, call, owner } = await setup()
    const agent = await owner()
    await call(undefined, { run_in_background: true }, agent)
    const job = ctx.jobs.list(agent.id)[0]!
    agent.session.append('job/settled', {
      jobId: job.id, owner: agent.id, kind: job.kind, label: job.label, startedAt: job.startedAt,
      status: 'killed', finishedAt: Date.now(), cause: 'producer', producerReported: true,
      executionTimeout: { timeoutMs: 1000, stopConfirmed: true },
    })
    expect(await call(undefined, { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RETRY_LIMIT' } } })
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(1)
    expect(state.jobs).toEqual({})
  })

  it('counts foreground timeouts when promotion is disabled', async () => {
    const { shell, call, owner } = await setup({ promoteOnTimeout: false })
    const agent = await owner()
    const execute = shell.execute.bind(shell)
    vi.spyOn(shell, 'execute').mockImplementation(async (spec) => {
      const proc = await execute(spec)
      return { ...proc, result: async () => {
        proc.kill()
        return { ...(await proc.result()), timedOut: true, aborted: false }
      } }
    })
    expect((await call(undefined, {}, agent)).isError).toBe(false)
    expect(await call(undefined, {}, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RETRY_LIMIT' } } })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'bash/execution-timeout')).toHaveLength(1)
  })

  it('replays timeout admission identically from a checkpoint and suffix', async () => {
    const { call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    await call(undefined, { run_in_background: true }, agent)
    const prefix = agent.session.snapshotEvents()
    const checkpoint = prefix.reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    await vi.advanceTimersByTimeAsync(100)
    const events = agent.session.snapshotEvents()
    const full = events.reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(events.slice(prefix.length).reduce(executionAttemptsDefinition.apply, structuredClone(checkpoint))).toEqual(full)
    expect(executionAttemptsDefinition.stateVersion).toBe(2)
    expect(full.total).toBe(1)
    expect(full.jobs).toEqual({})
    expect(executionFingerprint('grep needle .', '/a')).not.toBe(executionFingerprint('grep needle .', '/b'))
    expect(executionFingerprint('grep needle .', '/a')).not.toBe(executionFingerprint('grep needle .', '/a', 'remote'))
  })

  it('leaves ordinary background work without a deadline by default', async () => {
    const { ctx, call } = await setup({})
    const result = await call('sleep 30', { run_in_background: true })
    expect(result.isError).toBe(false)
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(600_001)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'running' })
    expect(ctx.jobs.get(id).executionTimeout).toBeUndefined()
    ctx.jobs.kill(id)
    await vi.advanceTimersByTimeAsync(0)
  })

  it('leaves the general deadline unset when the plugin config schema applies defaults', async () => {
    const config = ToolBash.Config({})
    expect(config.executionTimeoutMs).toBeUndefined()
    expect(config.scanExecutionTimeoutMs).toBe(600_000)
    const { ctx, call } = await setup(config)
    const result = await call('sleep 30', { run_in_background: true })
    expect(result.isError).toBe(false)
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(600_001)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'running' })
    expect(ctx.jobs.get(id).executionTimeout).toBeUndefined()
    ctx.jobs.kill(id)
    await vi.advanceTimersByTimeAsync(0)
  })

  it('stops a search background command at the default ten-minute scan deadline', async () => {
    const { ctx, call } = await setup({})
    const result = await call('grep needle .', { run_in_background: true })
    expect(result.isError).toBe(false)
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(599_999)
    expect(ctx.jobs.get(id).status).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', executionTimeout: { timeoutMs: 600_000, stopConfirmed: true } })
  })

  it('does not classify an ordinary command by its search-like arguments', async () => {
    const { ctx, call } = await setup({})
    const result = await call('echo grep needle', { run_in_background: true })
    expect(result.isError).toBe(false)
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(600_001)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'running' })
    ctx.jobs.kill(id)
    await vi.advanceTimersByTimeAsync(0)
  })

  it('retains an explicit general deadline for ordinary work after promotion', async () => {
    const { ctx, shell, call } = await setup({ executionTimeoutMs: 500 })
    const pending = call('sleep 30', { timeoutMs: 100 })
    await shell.started.promise
    const id = ctx.jobs.list()[0]!.id
    await vi.advanceTimersByTimeAsync(100)
    expect(body(await pending)).toContain(`moved to background job ${id}`)
    await vi.advanceTimersByTimeAsync(399)
    expect(ctx.jobs.get(id).status).toBe('running')
    await vi.advanceTimersByTimeAsync(1)
    expect(ctx.jobs.get(id)).toMatchObject({ status: 'killed', executionTimeout: { timeoutMs: 500, stopConfirmed: true } })
  })

  it('does not charge an ordinary foreground timeout to the search budget', async () => {
    const { shell, call, owner } = await setup({ promoteOnTimeout: false })
    const agent = await owner()
    const execute = shell.execute.bind(shell)
    vi.spyOn(shell, 'execute').mockImplementation(async (spec) => {
      const proc = await execute(spec)
      return { ...proc, result: async () => {
        proc.kill()
        return { ...(await proc.result()), timedOut: true, aborted: false }
      } }
    })
    expect((await call('sleep 30', {}, agent)).isError).toBe(false)
    expect((await call('sleep 30', {}, agent)).isError).toBe(false)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'bash/execution-timeout')).toHaveLength(0)
    const state = events.reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(0)
    expect(state.timeouts).toEqual({})
  })

  it('keeps an unlabeled foreground search marker blocking only later searches', async () => {
    const { shell, call, owner } = await setup({ promoteOnTimeout: false })
    const agent = await owner()
    const execute = shell.execute.bind(shell)
    vi.spyOn(shell, 'execute').mockImplementation(async (spec) => {
      const proc = await execute(spec)
      return { ...proc, result: async () => {
        proc.kill()
        return { ...(await proc.result()), timedOut: true, aborted: false }
      } }
    })
    expect((await call('grep needle .', {}, agent)).isError).toBe(false)
    expect(await call('grep needle .', {}, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RETRY_LIMIT' } } })
    expect((await call('sleep 30', {}, agent)).isError).toBe(false)
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(1)
    expect(state.jobs).toEqual({})
  })

  it('keeps ordinary work allowed after search timeouts exhaust the request recovery limit', async () => {
    const { call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    for (const command of ['grep first .', 'grep second ./src', 'grep third ./lib']) {
      expect((await call(command, { run_in_background: true }, agent)).isError).toBe(false)
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(await call('grep fourth ./test', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_TIMEOUT_RECOVERY_LIMIT' } } })
    expect((await call('sleep 30', { run_in_background: true }, agent)).isError).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(3)
    expect(state.jobs).toEqual({})
    expect((await call('sleep 30', { run_in_background: true }, agent)).isError).toBe(false)
    expect(agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init()).total).toBe(3)
  })

  it('blocks ordinary commands when a search timeout has an unconfirmed stop', async () => {
    const { shell, call, owner } = await setup({ executionTimeoutMs: 100 })
    shell.holdResources = true
    const agent = await owner()
    await call('grep needle .', { run_in_background: true }, agent)
    await vi.advanceTimersByTimeAsync(120)
    expect(await call('grep alternate ./src', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_STOP_UNCONFIRMED' } } })
    expect(await call('sleep 30', { run_in_background: true }, agent)).toMatchObject({ isError: true, error: { info: { code: 'BASH_STOP_UNCONFIRMED' } } })
  })

  it('does not charge an ordinary job whose truncated label starts like a search', async () => {
    const { call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    const command = `grep needle . # ${'x'.repeat(400)}\nsleep 30`
    expect((await call(command, { run_in_background: true }, agent)).isError).toBe(false)
    const registered = agent.session.snapshotEvents().find(event => event.type === 'bash/execution-registered')!
    expect(registered.data.searchOnly).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    const timeout = agent.session.snapshotEvents().find(event => event.type === 'job/execution-timeout')!
    expect(timeout.data.label).toMatch(/^grep needle \./)
    expect(timeout.data.label).not.toBe(command)
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(0)
    expect(state.timeouts).toEqual({})
    expect(state.jobs).toEqual({})
  })

  it('charges a search job with a truncated label from its explicit search flag', async () => {
    const { call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    const command = `grep needle . # ${'x'.repeat(400)}`
    expect((await call(command, { run_in_background: true }, agent)).isError).toBe(false)
    const registered = agent.session.snapshotEvents().find(event => event.type === 'bash/execution-registered')!
    expect(registered.data.searchOnly).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    const timeout = agent.session.snapshotEvents().find(event => event.type === 'job/execution-timeout')!
    expect(timeout.data.label).toMatch(/^grep needle \./)
    expect(timeout.data.label).not.toBe(command)
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(1)
    expect(state.jobs).toEqual({})
  })

  it('infers search timeouts from the label for legacy registration events without a flag', async () => {
    const { ctx, call, owner } = await setup({ executionTimeoutMs: 100 })
    const agent = await owner()
    const command = `grep needle . # ${'x'.repeat(400)}\nsleep 30`
    expect((await call(command, { run_in_background: true }, agent)).isError).toBe(false)
    const job = ctx.jobs.list(agent.id)[0]!
    const registered = agent.session.snapshotEvents().find(event => event.type === 'bash/execution-registered')!
    agent.session.append('bash/execution-registered', { jobId: job.id, fingerprint: registered.data.fingerprint })
    const before = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(before.jobs[job.id]!.searchOnly).toBeUndefined()
    await vi.advanceTimersByTimeAsync(100)
    const timeout = agent.session.snapshotEvents().find(event => event.type === 'job/execution-timeout')!
    expect(timeout.data.label).toMatch(/^grep needle \./)
    const state = agent.session.snapshotEvents().reduce(executionAttemptsDefinition.apply, executionAttemptsDefinition.init())
    expect(state.total).toBe(1)
    expect(state.jobs).toEqual({})
  })
})
