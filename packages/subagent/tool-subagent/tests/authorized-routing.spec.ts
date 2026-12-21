import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { callSubagent, modelSelectionSetupAgent, setup, testToolSignal, text } from './harness.ts'

const route = { provider: 'acp:demo', model: 'fast' }
const task = { ...route, prompt: 'review', description: 'review code' }

async function externalSetup(maxDepth = 1) {
  const ctx = await setup({ provider: 'mock', withModelSelection: true, maxDepth })
  const policy = vi.spyOn(ctx.subagentModelSelection, 'allowedRoutes').mockReturnValue([route])
  const resolveModel = vi.fn(async (_model: string, _signal?: AbortSignal) => {})
  const backend = ctx.subagents.getProvider('mock')!
  const start = vi.fn((request: ResolvedSubagentStartRequest) => backend.start!(request))
  const remove = ctx.subagents.registerProvider({
    name: route.provider, inheritsParentContext: false,
    capabilities: { agentOptions: false, agentPreset: false, depthLimit: false, outputSchema: false, modelSelection: true },
    listModels: async () => [{ id: route.model }], resolveModel, start,
  })
  return { ctx, policy, resolveModel, start, remove }
}

it('passes an authorized external model without native agent options', async () => {
  const { ctx, start, resolveModel } = await externalSetup()
  const result = await callSubagent(ctx, task)
  expect(text(result)).toContain('started subagent')
  expect(resolveModel).toHaveBeenCalledWith('fast', expect.any(AbortSignal))
  expect(start).toHaveBeenCalledOnce()
  const [request] = start.mock.calls[0]!
  expect(request.model).toBe('fast')
  expect(request.label).toBe('review code (fast)')
  expect(request).not.toHaveProperty('agentOptions')
  expect(request).not.toHaveProperty('maxDepth')
})

it('denies unauthorized models, unsupported effort and excessive depth before contacting an external provider', async () => {
  const { ctx, resolveModel, start } = await externalSetup(0)
  for (const args of [{ ...task, model: 'other' }, { ...task, reasoning_effort: 'high' }, task]) {
    expect((await callSubagent(ctx, args)).isError).toBe(true)
  }
  expect(resolveModel).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

it.each(['cancel', 'revoke', 'unload'])('blocks external launch after %s during resolution', async (action) => {
  const { ctx, resolveModel, start, policy, remove } = await externalSetup()
  const controller = new AbortController()
  resolveModel.mockImplementationOnce(async (_model, signal) => {
    if (action === 'revoke') policy.mockReturnValue(undefined)
    if (action === 'unload') remove()
    if (action === 'cancel') {
      controller.abort()
      expect(signal?.aborted).toBe(true)
    }
  })
  expect((await callSubagent(ctx, task, { signal: controller.signal })).isError).toBe(true)
  expect(resolveModel).toHaveBeenCalledOnce()
  expect(start).not.toHaveBeenCalled()
})

it('authorizes only visible native spawn routes and directs results to the caller', async () => {
  const ctx = await setup({ provider: 'spawn', withModelSelection: true, maxDepth: 2, agentOptions: { maxTokens: 64 } })
  const remove = ctx.subagents.registerProvider({
    name: 'spawn', continuable: true, inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, depthLimit: true, outputSchema: true },
  })
  const parent = modelSelectionSetupAgent(ctx)
  const request = { parent, provider: 'spawn', model: { provider: 'alpha', model: 'fast-model' }, signal: testToolSignal, label: 'review', prompt: [] }
  const start = vi.spyOn(ctx.subagents, 'startActivation').mockRejectedValue(new Error('dispatch reached'))
  await expect(ctx.subagents.startAuthorizedActivation('subagent', { ...request, model: route })).rejects.toMatchObject({ code: 'MODEL_ROUTE_NOT_ALLOWED' })
  await expect(ctx.subagents.startAuthorizedActivation('subagent', { ...request, provider: 'fork' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  await expect(ctx.subagents.startAuthorizedActivation('subagent', { ...request, model: { provider: 'alpha', model: 'other' } })).rejects.toMatchObject({ code: 'MODEL_ROUTE_NOT_ALLOWED' })
  expect(start).not.toHaveBeenCalled()
  await expect(ctx.subagents.startAuthorizedActivation('subagent', request)).rejects.toThrow('dispatch reached')
  expect(start).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'spawn', delivery: 'caller', maxDepth: 2,
    agentOptions: { ...request.model, maxTokens: 64, reasoningEffort: undefined },
  }))
  const peer = await ctx.agents.create({ sessionId: brandString<SessionId>('other-scope') })
  await expect(ctx.subagents.startAuthorizedActivation('subagent', { ...request, parent: peer.agent })).rejects.toMatchObject({ code: 'NO_PROVIDER' })
  remove()
  await expect(ctx.subagents.startAuthorizedActivation('subagent', request)).rejects.toMatchObject({ code: 'NO_PROVIDER' })
})

it('rejects a recursive host request even when the configured depth allows grandchildren', async () => {
  const ctx = await setup({
    provider: 'spawn', withModelSelection: true, maxDepth: 3, parentAgentOptions: { subagentDepth: 1 },
  })
  ctx.subagents.registerProvider({
    name: 'spawn', continuable: true, inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, depthLimit: true, outputSchema: true },
  })
  const start = vi.spyOn(ctx.subagents, 'startActivation')
  await expect(ctx.subagents.startAuthorizedActivation('subagent', {
    parent: modelSelectionSetupAgent(ctx), provider: 'spawn', model: { provider: 'alpha', model: 'fast-model' },
    signal: testToolSignal, label: 'review', prompt: [],
  })).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  expect(start).not.toHaveBeenCalled()
})

it('never dispatches through a native backend after the external provider unloads', async () => {
  const { ctx, remove } = await externalSetup()
  remove()
  const start = vi.spyOn(ctx.subagents, 'startActivation')
  expect((await callSubagent(ctx, task)).error?.info?.code).toBe('NO_PROVIDER')
  expect(start).not.toHaveBeenCalled()
})
