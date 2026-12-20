import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { resolveCompactSpec, resolveTargetPolicy } from '../src/config.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

async function loadYaml(lines: readonly string[]): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'dsh-token-meter-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [...lines, ''].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session-store', SessionStore],
    ['@deepseek-ai/dsh-session-data-persisted', PersistedSessionDataService],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-token-meter', TokenMeter],
    ['@deepseek-ai/dsh-compaction-tool-result-pruner', ToolResultPruner],
    ['@deepseek-ai/dsh-compaction-basic', BasicCompactionEngine],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

describe('real Loader composition', () => {
  it('retires older catalogs and runtime snapshots in restored history before admission', async () => {
    const ctx = await loadYaml([
      "- name: '@deepseek-ai/dsh-llm'",
      "- name: '@deepseek-ai/dsh-session-store'",
      "- name: '@deepseek-ai/dsh-session-data-persisted'",
      "- name: '@deepseek-ai/dsh-session-projection'",
      "- name: '@deepseek-ai/dsh-token-meter'",
      "- name: '@deepseek-ai/dsh-compaction-basic'",
      '  config:',
      '    auto: false',
    ])
    const original = await createDetachedSession(ctx, { id: brandString<SessionId>('before') })
    const catalog = (text: string) => createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'skill-catalog', form: 'catalog', entries: [] },
    })
    const runtime = (text: string) => createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    })
    const user = createUserMessage({ content: [{ type: 'text', text: 'A' }], source: { kind: 'user' } })
    const latest = [catalog('A'), runtime('now')]
    for (const message of [catalog('A'), runtime('then'), user, catalog('B'), ...latest]) {
      original.append('user/message', message, { surfaceOp: 'append' })
    }
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('restored'), seed: original.snapshotEvents() })
    const admit = (target: Agent['session'], step: number) => {
      const dispatch = agentEvents(ctx, { session: target, options: {} } as Agent)
      dispatch.waterfall('agent/request-admitted', { turn: 1, step }, () => undefined)
    }
    admit(session, 1)
    expect(session.deriveMessages()).toEqual([user, ...latest])
    const saved = session.snapshotEvents()
    expect(saved.filter(e => e.type === 'compaction/prune')).toHaveLength(3)
    expect(saved.filter(e => e.type === 'user/message')).toHaveLength(6)
    const price = ctx.tokenMeter.measure(session)
    expect(price.nodes.reduce((sum, node) => sum + node.tokens, 0)).toBe(
      [user, ...latest].reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0),
    )
    const replay = await createDetachedSession(ctx, { id: brandString<SessionId>('after'), seed: saved })
    const before = replay.snapshotEvents()
    admit(replay, 2)
    expect(replay.snapshotEvents()).toEqual(before)
    expect(replay.deriveMessages()).toEqual([user, ...latest])
    expect(ctx.tokenMeter.measure(replay).surfaceTokens).toBe(price.surfaceTokens)
  })

  it('loads the shipped token-meter, pruning, and compaction-basic YAML order', async () => {
    const loaded = await loadYaml([
      "- name: '@deepseek-ai/dsh-llm'",
      "- name: '@deepseek-ai/dsh-session-store'",
      "- name: '@deepseek-ai/dsh-session-data-persisted'",
      "- name: '@deepseek-ai/dsh-session-projection'",
      "- name: '@deepseek-ai/dsh-token-meter'",
      "- name: '@deepseek-ai/dsh-compaction-tool-result-pruner'",
      '  config:',
      '    thresholdChars: 100',
      '    headChars: 20',
      '    tailChars: 10',
      "- name: '@deepseek-ai/dsh-compaction-basic'",
      '  config:',
      '    thresholdRatio: 0.5',
      '    headroomTokens: 4000',
      '    modelPolicies:',
      '      - provider: mock',
      '        model: small',
      '        headroomTokens: 0',
      '        maxTokens: 32',
      '    retainRatio: 0.125',
      '    auto: false',
    ])

    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])
    expect(loaded.get('toolResultPruner')).toBeInstanceOf(ToolResultPruner)
    expect(loaded.get('compaction')).toBeInstanceOf(BasicCompactionEngine)
    expect((loaded.compaction as BasicCompactionEngine).config).toMatchObject({
      thresholdRatio: 0.5,
      headroomTokens: 4000,
      modelPolicies: [{ provider: 'mock', model: 'small', headroomTokens: 0, maxTokens: 32 }],
      retainRatio: 0.125,
      auto: false,
    })
  })

  it('distinguishes omitted headroom from a fixed per-model reserve after YAML loading', async () => {
    const loaded = await loadYaml([
      "- name: '@deepseek-ai/dsh-llm'",
      "- name: '@deepseek-ai/dsh-session-store'",
      "- name: '@deepseek-ai/dsh-session-data-persisted'",
      "- name: '@deepseek-ai/dsh-session-projection'",
      "- name: '@deepseek-ai/dsh-token-meter'",
      "- name: '@deepseek-ai/dsh-compaction-basic'",
      '  config:',
      '    modelPolicies:',
      '      - provider: mock',
      '        model: fixed',
      '        headroomTokens: 65536',
    ])
    const { config } = loaded.compaction as BasicCompactionEngine
    const thresholds = ['default', 'fixed'].map(model => resolveCompactSpec(
      resolveTargetPolicy(config, { provider: 'mock', model }), 272_000, 128_000,
    ).thresholdTokens)
    expect(thresholds).toEqual([111_232, 78_464])
    const small = resolveTargetPolicy(config, { provider: 'mock', model: 'small' })
    expect(resolveCompactSpec(small, 128_000, 8_192).thresholdTokens).toBe(62_464)
  })

  it('rejects stale token-meter config after Schemastery normalization', async () => {
    context = new Context()
    await context.plugin(PersistedSessionDataService)
    await context.plugin(SessionProjectionRegistry)
    await expect(context.plugin(TokenMeter, {
      contextWindow: 4096,
    } as never)).rejects.toThrow(/TokenMeterConfig: unknown key "contextWindow"/)
  })

  it('rejects stale compaction-basic config after Schemastery normalization', async () => {
    context = new Context()
    await context.plugin(LlmRuntime)
    await context.plugin(SessionStore)
    await context.plugin(PersistedSessionDataService)
    await context.plugin(SessionProjectionRegistry)
    await context.plugin(TokenMeter)
    await expect(context.plugin(BasicCompactionEngine, {
      models: { legacy: { thresholdRatio: 0.5 } },
    } as never)).rejects.toThrow(/BasicCompactionConfig: unknown key "models"/)
  })

  it('rejects a capacity-independent merged ratio conflict during plugin load', async () => {
    context = new Context()
    await context.plugin(LlmRuntime)
    await context.plugin(SessionStore)
    await context.plugin(PersistedSessionDataService)
    await context.plugin(SessionProjectionRegistry)
    await context.plugin(TokenMeter)
    await expect(context.plugin(BasicCompactionEngine, {
      retainRatio: 0.2,
      modelPolicies: [{
        provider: 'test-provider',
        model: 'test-model',
        thresholdRatio: 0.1,
      }],
    })).rejects.toThrow(/modelPolicies\[0\]: retainRatio \(0.2\).*thresholdRatio \(0.1\)/)
  })

  it('rejects an incomplete model-policy summarization pair during plugin load', async () => {
    context = new Context()
    await context.plugin(LlmRuntime)
    await context.plugin(SessionStore)
    await context.plugin(PersistedSessionDataService)
    await context.plugin(SessionProjectionRegistry)
    await context.plugin(TokenMeter)
    await expect(context.plugin(BasicCompactionEngine, {
      summarizationProvider: 'default-provider',
      summarizationModel: 'default-model',
      modelPolicies: [{
        provider: 'test-provider',
        model: 'test-model',
        summarizationModel: '',
      }],
    })).rejects.toThrow(/modelPolicies\[0\].*must be set together/)
  })
})
