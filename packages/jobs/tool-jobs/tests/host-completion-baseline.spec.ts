import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import FsLocal from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as BashEnvPlugin from '@deepseek-ai/dsh-shell-env'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const EXPECTED_PLUGINS = [
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-fs-local',
  '@deepseek-ai/dsh-working-directory',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-tool-executor-native',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-loop',
  '@deepseek-ai/dsh-jobs-local',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-shell-env',
  '@deepseek-ai/dsh-bash-local',
  '@deepseek-ai/dsh-tool-bash',
] as const

const LOADER_MODULES = new Map<string, object>([
  ['@deepseek-ai/dsh-llm', LlmRuntime],
  ['@deepseek-ai/dsh-session', SessionStore],
  ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlSessionPersistence],
  ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
  ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
  ['@deepseek-ai/dsh-fs-local', FsLocal],
  ['@deepseek-ai/dsh-working-directory', WorkingDirectory],
  ['@deepseek-ai/dsh-tools', ToolRuntime],
  ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
  ['@deepseek-ai/dsh-agent', AgentRegistry],
  ['@deepseek-ai/dsh-agent-loop', AgentLoop],
  ['@deepseek-ai/dsh-jobs-local', LocalJobRegistry],
  ['@deepseek-ai/dsh-tool-jobs', ToolJobs],
  ['@deepseek-ai/dsh-subprocess-local', LocalSubprocessRuntime],
  ['@deepseek-ai/dsh-shell-env', BashEnvPlugin],
  ['@deepseek-ai/dsh-bash-local', LocalBashExecutor],
  ['@deepseek-ai/dsh-tool-bash', ToolBash],
])

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function collectJsonlFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectJsonlFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full)
  }
  return out.sort()
}

function assistantText(event: SessionEvent): string {
  if (event.type !== 'assistant/message') return ''
  return event.data.message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function userText(event: SessionEvent): string {
  if (event.type !== 'user/message') return ''
  return event.data.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('host completion baseline via real Cordis Loader', () => {
  it('delivers a real 45s background bash completion to an idle top-level agent without extra human input', async () => {
    const configuredEvidenceDir = process.env.CALLBACK_EVIDENCE_DIR?.trim()
    const evidenceDir = configuredEvidenceDir && configuredEvidenceDir.length > 0
      ? configuredEvidenceDir
      : mkdtempSync(join(tmpdir(), 'dsh-callback-evidence-'))
    mkdirSync(evidenceDir, { recursive: true })

    const homeDir = join(evidenceDir, 'baseline-host-home')
    const sessionRoot = join(homeDir, 'sessions')
    const spillDir = join(homeDir, 'spill')
    const workspaceDir = join(homeDir, 'workspace')
    mkdirSync(sessionRoot, { recursive: true })
    mkdirSync(spillDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    vi.stubEnv('DSH_HOME', homeDir)

    const configPath = join(homeDir, 'cordis.yml')
    writeFileSync(configPath, [
      '- name: "@deepseek-ai/dsh-llm"',
      '- name: "@deepseek-ai/dsh-session"',
      '- name: "@deepseek-ai/dsh-session-persistence-jsonl"',
      '  config:',
      `    root: ${JSON.stringify(sessionRoot)}`,
      '    compression: none',
      '- name: "@deepseek-ai/dsh-session-projection"',
      '- name: "@deepseek-ai/dsh-system-prompt"',
      '  config: {}',
      '- name: "@deepseek-ai/dsh-fs-local"',
      '- name: "@deepseek-ai/dsh-working-directory"',
      '- name: "@deepseek-ai/dsh-tools"',
      '- name: "@deepseek-ai/dsh-tool-executor-native"',
      '- name: "@deepseek-ai/dsh-agent"',
      '- name: "@deepseek-ai/dsh-agent-loop"',
      '  config:',
      '    agents: []',
      '- name: "@deepseek-ai/dsh-jobs-local"',
      '- name: "@deepseek-ai/dsh-tool-jobs"',
      '- name: "@deepseek-ai/dsh-subprocess-local"',
      '- name: "@deepseek-ai/dsh-shell-env"',
      '  config:',
      `    dshHome: ${JSON.stringify(homeDir)}`,
      '- name: "@deepseek-ai/dsh-bash-local"',
      '  config:',
      '    timeoutMs: 120000',
      '- name: "@deepseek-ai/dsh-tool-bash"',
      '',
    ].join('\n'), 'utf8')

    const testStartedAt = Date.now()
    const importedSpecifiers: string[] = []
    const statusHistory: Array<{ status: string; atMs: number }> = []
    const jobLifecycle: Array<{ type: string; jobId: string; status: string; cause?: string; awaited?: boolean; atMs: number }> = []
    let thirdRequestMessages = ''
    let thirdRequestAt: number | undefined
    let initialFollowupAt: number | undefined
    let firstTurnEndAt: number | undefined
    let firstIdleAt: number | undefined
    let secondTurnStartAt: number | undefined
    let noticeLoggedAt: number | undefined
    let consumedDoneAt: number | undefined
    let secondTurnEndAt: number | undefined
    let jobStartedAt: number | undefined
    let jobSettledAt: number | undefined
    let firstIdleSnapshot: {
      atMs: number
      agentStatus: string
      jobs: Array<{ id: string; kind: string; status: string; label: string }>
      noticePresentAtFirstIdle: boolean
    } | undefined

    let ctx: Context | undefined
    let agent: Agent | undefined
    let unsubscribeJobs: (() => void) | undefined
    let testFailure: unknown
    let flushed = false

    const adapter = new MockAdapter([
      toolCallResponse('call-bg-1', 'bash', {
        command: 'sleep 45; echo done',
        description: 'real idle completion baseline',
        run_in_background: true,
      }),
      textResponse('Started'),
      (options) => {
        thirdRequestAt = Date.now()
        thirdRequestMessages = JSON.stringify(options.messages)
        return textResponse('CONSUMED_DONE')
      },
    ])

    try {
      ctx = new Context()
      ctx.baseUrl = `${pathToFileURL(homeDir).href}/`
      await ctx.plugin(Loader)
      ctx.loader.builtins.include = Include
      // Redirect plugin imports through the fixture map on the real internal
      // loader: only `import` is replaced, so no loader surface is fabricated.
      const loaderInternal = ctx.loader.internal
      if (loaderInternal === undefined) throw new Error('loader internals are unavailable in this runtime')
      loaderInternal.import = async (specifier: string) => {
        importedSpecifiers.push(specifier)
        return LOADER_MODULES.get(specifier)
      }

      await ctx.loader.create({
        name: 'cordis:include',
        config: { path: pathToFileURL(configPath).href },
      })
      await ctx.loader.await()

      for (const expectedPlugin of EXPECTED_PLUGINS) {
        expect(importedSpecifiers).toContain(expectedPlugin)
      }
      expect(ctx.jobs).toBeInstanceOf(LocalJobRegistry)
      expect(ctx.get('llm')).toBeDefined()
      expect(ctx.get('sessions')).toBeDefined()
      expect(ctx.get('fs')).toBeDefined()
      expect(ctx.get('workingDirectory')).toBeDefined()
      expect(ctx.get('tools')).toBeDefined()
      expect(ctx.get('systemPrompt')).toBeDefined()
      expect(ctx.get('agents')).toBeDefined()
      expect(ctx.get('agentLoop')).toBeDefined()

      ctx.llm.registerAdapter(['mock'], adapter)

      const sessionId = brandString<SessionId>(`baseline-host-${Date.now()}`)
      agent = await ctx.agentLoop.create(sessionId, { provider: 'mock', model: 'mock' }, { cwd: workspaceDir })

      expect(agent.session.header.parentSession).toBeUndefined()
      expect(agent.session.header.origin).not.toBe('subagent')
      expect(agent.session.header.cwd).toBe(workspaceDir)
      expect(ctx.agents.get(agent.id)).toBe(agent)

      const firstTurnEnd = createDeferred<SessionEvent>()
      const firstIdle = createDeferred<undefined>()
      const jobSettledInSession = createDeferred<SessionEvent>()
      const jobSettledInRegistry = createDeferred<undefined>()
      const secondTurnEnd = createDeferred<SessionEvent>()
      const consumedDone = createDeferred<SessionEvent>()

      let turnStartCount = 0
      let turnEndCount = 0

      const captureFirstIdleIfReady = (): void => {
        if (agent === undefined || firstIdleSnapshot !== undefined) return
        if (turnEndCount < 1 || agent.status !== 'idle') return
        firstIdleAt = Date.now()
        const jobs = ctx!.jobs.list(agent.id).map(job => ({
          id: job.id,
          kind: job.kind,
          status: job.status,
          label: job.label,
        }))
        const noticePresent = agent.session.snapshotEvents().some(
          event => event.type === 'user/message' && event.data.source.kind === 'tool-jobs',
        )
        firstIdleSnapshot = {
          atMs: firstIdleAt,
          agentStatus: agent.status,
          jobs,
          noticePresentAtFirstIdle: noticePresent,
        }
        firstIdle.resolve(undefined)
      }

      ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject !== agent) return
        statusHistory.push({ status, atMs: Date.now() })
        captureFirstIdleIfReady()
      })

      ctx.on('session/event', (session, event) => {
        if (agent === undefined || session !== agent.session) return
        const eventType: string = event.type
        if (event.type === 'turn/start') {
          turnStartCount += 1
          if (turnStartCount === 2) secondTurnStartAt = Date.now()
        } else if (event.type === 'turn/end') {
          turnEndCount += 1
          if (turnEndCount === 1) {
            firstTurnEndAt = Date.now()
            firstTurnEnd.resolve(event)
            captureFirstIdleIfReady()
          } else if (turnEndCount === 2) {
            secondTurnEndAt = Date.now()
            secondTurnEnd.resolve(event)
          }
        } else if (eventType === 'job/settled') {
          jobSettledAt ??= Date.now()
          jobSettledInSession.resolve(event)
        } else if (event.type === 'user/message' && event.data.source.kind === 'tool-jobs') {
          noticeLoggedAt ??= Date.now()
        } else if (event.type === 'assistant/message' && assistantText(event).includes('CONSUMED_DONE')) {
          consumedDoneAt ??= Date.now()
          consumedDone.resolve(event)
        }
      })

      unsubscribeJobs = ctx.jobs.events.subscribe({ owners: 'scope' }, (event) => {
        const atMs = Date.now()
        if (event.type === 'registered') {
          jobStartedAt ??= atMs
          jobLifecycle.push({ type: event.type, jobId: event.job.id, status: event.job.status, atMs })
        } else if (event.type === 'settled') {
          jobSettledAt ??= atMs
          jobLifecycle.push({
            type: event.type,
            jobId: event.job.id,
            status: event.job.status,
            cause: event.cause,
            awaited: event.awaited,
            atMs,
          })
          jobSettledInRegistry.resolve(undefined)
        }
      })

      initialFollowupAt = Date.now()
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Run sleep 45; echo done in the background.' }],
        source: { kind: 'user' },
      }))

      await firstTurnEnd.promise
      await firstIdle.promise

      expect(firstIdleSnapshot).toBeDefined()
      expect(firstIdleSnapshot?.agentStatus).toBe('idle')
      expect(firstIdleSnapshot?.noticePresentAtFirstIdle).toBe(false)
      expect(firstIdleSnapshot?.jobs.some(job => job.kind === 'bash' && job.status === 'running')).toBe(true)

      await Promise.all([
        jobSettledInSession.promise,
        jobSettledInRegistry.promise,
        consumedDone.promise,
        secondTurnEnd.promise,
      ])

      await ctx.sessions.flush(agent.session)
      flushed = true

      const log = agent.session.snapshotEvents()
      const turnEnds = log.filter(event => event.type === 'turn/end')
      const turnStarts = log.filter(event => event.type === 'turn/start')
      const jobSettledEvent = log.find((event) => {
        const kind: string = event.type
        return kind === 'job/settled'
      })
      const noticeEvent = log.find(
        event => event.type === 'user/message' && event.data.source.kind === 'tool-jobs',
      )
      const consumedAssistantEvent = log.findLast(
        event => event.type === 'assistant/message' && assistantText(event).includes('CONSUMED_DONE'),
      )
      const humanMessages = log.filter(
        event => event.type === 'user/message' && event.data.source.kind === 'user',
      )

      expect(turnStarts).toHaveLength(2)
      expect(turnEnds).toHaveLength(2)
      expect(jobSettledEvent).toBeDefined()
      expect(noticeEvent).toBeDefined()
      expect(consumedAssistantEvent).toBeDefined()
      expect(humanMessages).toHaveLength(1)

      const firstTurnEndSeq = turnEnds[0]!.seq
      const jobSettledSeq = jobSettledEvent!.seq
      const secondTurnStartSeq = turnStarts[1]!.seq
      const noticeSeq = noticeEvent!.seq
      const consumedDoneSeq = consumedAssistantEvent!.seq
      const secondTurnEndSeq = turnEnds[1]!.seq

      expect(firstTurnEndSeq).toBeLessThan(jobSettledSeq)
      expect(jobSettledSeq).toBeLessThan(secondTurnStartSeq)
      expect(secondTurnStartSeq).toBeLessThan(noticeSeq)
      expect(noticeSeq).toBeLessThan(consumedDoneSeq)
      expect(consumedDoneSeq).toBeLessThan(secondTurnEndSeq)

      const serializedTools = JSON.stringify(adapter.requests[0]?.tools ?? [])
      expect(serializedTools).toContain('"bash"')
      expect(serializedTools).toContain('"job_output"')
      expect(serializedTools).toContain('"job_list"')
      expect(serializedTools).toContain('"job_kill"')

      expect(adapter.requests).toHaveLength(3)
      expect(thirdRequestMessages).toContain('done')
      expect(thirdRequestMessages).toContain('completed')
      expect(thirdRequestMessages).toContain('exit code: 0')
      expect(userText(noticeEvent!)).toContain('done')
      expect(userText(noticeEvent!)).toContain('completed')
      expect(userText(noticeEvent!)).toContain('exit code: 0')

      expect(jobStartedAt).toBeDefined()
      expect(jobSettledAt).toBeDefined()
      expect(jobSettledAt! - jobStartedAt!).toBeGreaterThanOrEqual(44_000)

      const jsonlFiles = collectJsonlFiles(sessionRoot)
      expect(jsonlFiles.length).toBeGreaterThanOrEqual(1)
      const matchingJsonl = jsonlFiles.find(file => readFileSync(file, 'utf8').includes(sessionId))
      expect(matchingJsonl).toBeDefined()
      const parsedLines = readFileSync(matchingJsonl!, 'utf8')
        .split('\n')
        .filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as { type?: string })
      expect(parsedLines.some(line => line.type === 'assistant/message')).toBe(true)
      expect(parsedLines.some(line => line.type === 'user/message')).toBe(true)
      expect(parsedLines.some(line => line.type === 'job/settled')).toBe(true)
    } catch (error) {
      testFailure = error
      throw error
    } finally {
      unsubscribeJobs?.()
      if (ctx !== undefined && agent !== undefined) {
        try {
          if (!flushed) {
            await ctx.sessions.flush(agent.session)
            flushed = true
          }
        } catch (flushError) {
          if (testFailure === undefined) testFailure = flushError
        }
      }

      const snapshot = agent !== undefined ? agent.session.snapshotEvents() : []
      const turnEnds = snapshot.filter(event => event.type === 'turn/end')
      const turnStarts = snapshot.filter(event => event.type === 'turn/start')
      const jobSettledEvent = snapshot.find((event) => {
        const kind: string = event.type
        return kind === 'job/settled'
      })
      const noticeEvent = snapshot.find(
        event => event.type === 'user/message' && event.data.source.kind === 'tool-jobs',
      )
      const consumedAssistantEvent = snapshot.findLast(
        event => event.type === 'assistant/message' && assistantText(event).includes('CONSUMED_DONE'),
      )
      const humanMessages = snapshot.filter(
        event => event.type === 'user/message' && event.data.source.kind === 'user',
      )

      const jsonlFiles = collectJsonlFiles(sessionRoot)
      const jsonlInventory = jsonlFiles.map((file) => {
        const raw = readFileSync(file, 'utf8')
        const lines = raw.split('\n').filter(line => line.trim().length > 0)
        return { file, byteLength: Buffer.byteLength(raw, 'utf8'), lineCount: lines.length }
      })

      if (agent !== undefined) {
        writeFileSync(join(evidenceDir, 'baseline-host-events.json'), `${JSON.stringify({
          header: agent.session.header,
          events: snapshot,
        }, null, 2)}\n`, 'utf8')
      }

      const seqSummary = {
        firstTurnEnd: turnEnds[0]?.seq ?? null,
        jobSettled: jobSettledEvent?.seq ?? null,
        secondTurnStart: turnStarts[1]?.seq ?? null,
        toolJobsNotice: noticeEvent?.seq ?? null,
        consumedDoneAssistant: consumedAssistantEvent?.seq ?? null,
        secondTurnEnd: turnEnds[1]?.seq ?? null,
      }
      const strictlyOrdered = seqSummary.firstTurnEnd !== null
        && seqSummary.jobSettled !== null
        && seqSummary.secondTurnStart !== null
        && seqSummary.toolJobsNotice !== null
        && seqSummary.consumedDoneAssistant !== null
        && seqSummary.secondTurnEnd !== null
        && seqSummary.firstTurnEnd < seqSummary.jobSettled
        && seqSummary.jobSettled < seqSummary.secondTurnStart
        && seqSummary.secondTurnStart < seqSummary.toolJobsNotice
        && seqSummary.toolJobsNotice < seqSummary.consumedDoneAssistant
        && seqSummary.consumedDoneAssistant < seqSummary.secondTurnEnd

      writeFileSync(join(evidenceDir, 'baseline-host-summary.json'), `${JSON.stringify({
        evidenceDir,
        homeDir,
        sessionRoot,
        workspaceDir,
        configPath,
        loader: {
          expectedPlugins: [...EXPECTED_PLUGINS],
          importedSpecifiers,
          allExpectedImported: EXPECTED_PLUGINS.every(name => importedSpecifiers.includes(name)),
        },
        timing: {
          testStartedAt,
          initialFollowupAt: initialFollowupAt ?? null,
          firstTurnEndAt: firstTurnEndAt ?? null,
          firstIdleAt: firstIdleAt ?? null,
          jobStartedAt: jobStartedAt ?? null,
          jobSettledAt: jobSettledAt ?? null,
          secondTurnStartAt: secondTurnStartAt ?? null,
          noticeLoggedAt: noticeLoggedAt ?? null,
          thirdRequestAt: thirdRequestAt ?? null,
          consumedDoneAt: consumedDoneAt ?? null,
          secondTurnEndAt: secondTurnEndAt ?? null,
          jobDurationMs: jobStartedAt !== undefined && jobSettledAt !== undefined ? jobSettledAt - jobStartedAt : null,
          idleToSettleMs: firstIdleAt !== undefined && jobSettledAt !== undefined ? jobSettledAt - firstIdleAt : null,
          settleToSecondTurnMs: jobSettledAt !== undefined && secondTurnStartAt !== undefined ? secondTurnStartAt - jobSettledAt : null,
        },
        seq: {
          ...seqSummary,
          strictlyOrdered,
        },
        status: {
          firstIdle: firstIdleSnapshot ?? null,
          finalAgentStatus: agent?.status ?? null,
          finalJobs: ctx !== undefined && agent !== undefined
            ? ctx.jobs.list(agent.id).map(job => ({ id: job.id, kind: job.kind, status: job.status, label: job.label }))
            : [],
          statusHistory,
          jobLifecycle,
        },
        noExtraHumanInput: {
          initialFollowupCallsByTest: 1,
          sendCallsByTest: 0,
          steerCallsByTest: 0,
          injectCallsByTest: 0,
          sentinelUsed: false,
          humanUserMessagesInSession: humanMessages.length,
        },
        llmMockLimitation: {
          soleTestDouble: 'MockAdapter (scripted LLM stream only)',
          realComponents: [...EXPECTED_PLUGINS, 'real child process: sleep 45; echo done'],
          thirdRequestHasDone: thirdRequestMessages.includes('done'),
          thirdRequestHasCompleted: thirdRequestMessages.includes('completed'),
          thirdRequestHasExitCode0: thirdRequestMessages.includes('exit code: 0'),
          requestCount: adapter.requests.length,
        },
        persistence: {
          flushed,
          jsonlInventory,
        },
        error: testFailure instanceof Error
          ? { name: testFailure.name, message: testFailure.message, stack: testFailure.stack }
          : testFailure !== undefined
            ? JSON.stringify(testFailure) ?? null
            : null,
      }, null, 2)}\n`, 'utf8')

      if (ctx !== undefined && agent !== undefined) {
        for (const job of ctx.jobs.list(agent.id)) {
          if (job.status === 'running' || job.status === 'stopping') {
            try {
              ctx.jobs.kill(job.id, agent.id, 'test teardown cleanup')
            } catch (killError) {
              void killError
            }
          }
        }
      }
      await agent?.ctx.fiber.dispose()
      await ctx?.fiber.dispose()
    }
  }, 90_000)
})
