import { AgentModel, modelSelectionProjectionDefinition } from '@deepseek-ai/dsh-agent'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createInboxStub, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent, InboxTarget } from '@deepseek-ai/dsh-agent'
import AttachmentStore from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageSource, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createScope } from '@deepseek-ai/dsh-scope'
import FileUploads from '@deepseek-ai/dsh-client-file-upload'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ApiSessionAgentController } from '../src/agent.ts'
import { SessionCommandController } from '../src/commands.ts'
import type { SessionPromptRequest, SessionRequestId } from '../src/types.ts'

const SOURCE = brandString<SessionId>('handoff-source')
const TARGET = brandString<SessionId>('handoff-target')

/** One live Agent with its own session log and inbox, as the prompt path expects. */
async function liveAgent(ctx: Context, id: SessionId): Promise<{ agent: Agent; followup: ReturnType<typeof vi.fn> }> {
  const session = await createLiveSession(ctx, { id, meta: { cwd: '/workspace' } })
  const inbox = createInboxStub()
  const accept = (target: InboxTarget, message: UserMessage): void => {
    const pending = target === 'next-turn' ? inbox.nextTurn : inbox.nextStep
    session.append('agent/inbox/spliced', { target, start: pending.length, inserted: [message] })
    inbox.append(target, message)
  }
  const followup = vi.fn((message: UserMessage) => { accept('next-turn', message) })
  const options = { provider: 'fixture', model: 'fixture-model' }
  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  const agent = {
    id,
    options,
    whenIdle: vi.fn(() => Promise.resolve()),
    runMaintenance: async () => { throw new Error('unexpected maintenance') },
    send: vi.fn(),
    inject: vi.fn(),
    session,
    model: new AgentModel(() => projection.stateOf(session), session, options),
    inbox,
    status: 'idle',
    ctx,
    steer: vi.fn((message: UserMessage) => { accept('next-step', message) }),
    followup,
    cancel: vi.fn(),
  } satisfies Agent
  agent.ctx = createScope(ctx, agent).ctx
  await ctx.agents.register(agent)
  return { agent, followup }
}

async function handoffHarness(
  handoff: (agent: Agent, request: SessionPromptRequest) => Promise<{ agent: Agent; sessionId: SessionId } | undefined>,
): Promise<{
  ctx: Context
  controller: SessionCommandController
  source: Agent
  sourceFollowup: ReturnType<typeof vi.fn>
  target: Agent
  targetFollowup: ReturnType<typeof vi.fn>
  validatePrompt: ReturnType<typeof vi.fn>
  handoffPrompt: ReturnType<typeof vi.fn>
}> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(CommandRuntime)
  const { agent: source, followup: sourceFollowup } = await liveAgent(ctx, SOURCE)
  const { agent: target, followup: targetFollowup } = await liveAgent(ctx, TARGET)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  ctx.provide('attachments', Object.setPrototypeOf({
    saveFile: () => Promise.reject(new Error('no files in fixture')),
    saveFileStream: () => Promise.reject(new Error('no files in fixture')),
    saveImages: () => Promise.reject(new Error('no images in fixture')),
    imageLimits: {
      maxImageBytes: 4, maxImagesPerMessage: 2, maxMessageImageBytes: 8,
      maxImagePixels: 64, maxImageDimension: 8, mediaTypes: ['image/png'],
    },
  }, AttachmentStore.prototype) as never)
  ctx.provide('connection', {
    fetch: { register: () => () => {} },
  } as never)
  new FileUploads(ctx)
  ctx.provide('llm', {
    listModels: async () => [{ id: 'fixture-model', name: 'Model' }],
    listProviders: () => [{ id: 'fixture', name: 'Fixture' }],
    resolveModelInfo: async () => ({ provider: 'fixture', id: 'fixture-model', name: 'Fixture' }),
  } as never)
  const validatePrompt = vi.fn()
  const handoffPrompt = vi.fn(handoff)
  ctx.provide('externalAgents', { validatePrompt, handoffPrompt } as never)
  const agents = new ApiSessionAgentController(ctx)
  vi.spyOn(agents, 'resolveAgent').mockImplementation(id => Promise.resolve(id === source.id
    ? { agent: source }
    : { error: new RemoteError('session/not-found', 'missing', { sessionId: id }) }))
  return {
    ctx,
    controller: new SessionCommandController(ctx, agents, '/workspace'),
    source,
    sourceFollowup,
    target,
    targetFollowup,
    validatePrompt,
    handoffPrompt,
  }
}

const userSource: MessageSource = { kind: 'user', rpcId: 'rpc-handoff' as SessionRequestId }

/** One ordinary text prompt addressed to the source Session. */
function promptRequest(requestId: string): SessionPromptRequest {
  return {
    sessionId: SOURCE,
    requestId: requestId as SessionRequestId,
    mode: 'queue',
    content: [{ type: 'text', text: 'continue' }],
  }
}

describe('engine handoff on prompt admission', () => {
  it('admits the prompt in the Session the runtime materialized', async () => {
    const h = await handoffHarness(async (agent, _request) => agent.id === SOURCE
      ? { agent: h.target, sessionId: TARGET }
      : undefined)
    const receipt = await h.controller.prompt(promptRequest('request-1'), userSource)
    expect(receipt).toEqual({ accepted: true, sessionId: TARGET })
    expect(h.handoffPrompt).toHaveBeenCalledTimes(1)
    expect(h.targetFollowup).toHaveBeenCalledTimes(1)
    expect(h.sourceFollowup).not.toHaveBeenCalled()
    // The capability check runs against the Agent that will actually run the turn.
    expect(h.validatePrompt).toHaveBeenCalledWith(h.target, expect.objectContaining({ sessionId: SOURCE }))
  })

  it('runs no handoff for maintenance prompts', async () => {
    const h = await handoffHarness(async () => ({ agent: h.target, sessionId: TARGET }))
    await expect(h.controller.prompt(
      { sessionId: SOURCE, requestId: 'request-2' as SessionRequestId, mode: 'queue', content: [] },
      { kind: 'retry', rpcId: 'retry-1' as SessionRequestId },
    )).rejects.toMatchObject({ code: 'session/agent-busy' })
    expect(h.handoffPrompt).not.toHaveBeenCalled()
  })

  it('surfaces a handoff failure without touching the addressed Session', async () => {
    const failure = new Error('switch refused')
    const h = await handoffHarness(async () => { throw failure })
    await expect(h.controller.prompt(promptRequest('request-3'), userSource)).rejects.toBe(failure)
    expect(h.sourceFollowup).not.toHaveBeenCalled()
    expect(h.targetFollowup).not.toHaveBeenCalled()
  })
})
