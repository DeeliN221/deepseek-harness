import type {} from '../src/dispatch-types.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { buildSessionHeader } from '@deepseek-ai/dsh-session'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { apply } from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

/**
 * Publish one Session through the real Store lifecycle. This package has no
 * AgentLoop testkit, so this performs the steps the loop performs: prepare the
 * created data, flush its seed, then enter and announce the Session.
 */
async function liveSession(ctx: Context, id: SessionId): Promise<Session> {
  const data = await ctx.sessionData.create(buildSessionHeader(id))
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  ctx.effect(function* () {
    yield ctx.sessions.enter(session)
    ctx.sessions.announce(session)
  })
  return session
}

async function harness() {
  const ctx = new Context(); contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(CommandRuntime)
  const fiber = ctx.plugin({ apply })
  await fiber
  const session = await liveSession(ctx, brandString<SessionId>('dispatch-one'))
  const agent = { id: session.id, session, ctx } as Agent
  return { ctx, agent, session, fiber }
}
const input = (enabled?: boolean) => createUserMessage({
  content: [{ type: 'text', text: 'implement the change' }],
  source: { kind: 'user', rpcId: 'rpc-test' as SessionRequestId, ...(enabled === undefined ? {} : { asyncDispatch: enabled }) },
})
async function admit(ctx: Context, agent: Agent, values: (boolean | undefined)[]) {
  const messages = values.map(value => input(value))
  const decision: PreStepDecision = { kind: 'enter', messages }
  return agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages, modelSelection: { provider: 'test', model: 'test' }, turn: 1, step: 1, signal: new AbortController().signal,
  }, () => Promise.resolve(decision))
}
function currentContext(ctx: Context, agent: Agent) {
  return ctx.systemPrompt.assemble({ agent }).then(assembly => assembly.contexts.map(section => section.text).join('\n'))
}

describe('historical async dispatch', () => {
  it.each([undefined, false, true])('ignores a queued input with asyncDispatch=%s', async (enabled) => {
    const { ctx, agent, session } = await harness()
    expect(ctx.sessionProjections.getProjections(session).values.asyncDispatch).toBe(false)
    expect(ctx.commands.list(agent).some(command => command.name === 'async-dispatch')).toBe(false)
    const before = session.snapshotEvents()
    await admit(ctx, agent, [enabled])
    expect(session.snapshotEvents()).toEqual(before)
    expect(await currentContext(ctx, agent)).not.toContain('session-dispatch-policy')
  })

  it('replays historical selections without changing subsequent prompts or writing new events', async () => {
    const { ctx, agent, session, fiber } = await harness()
    session.append('conversation/async-dispatch-selected', { enabled: true })
    session.append('conversation/async-dispatch-admitted', { enabled: true })
    expect(ctx.sessionProjections.getProjections(session).values.asyncDispatch).toBe(true)
    expect(await currentContext(ctx, agent)).not.toContain('session-dispatch-policy')
    const before = session.snapshotEvents()
    await admit(ctx, agent, [true, false])
    expect(session.snapshotEvents()).toEqual(before)
    expect(await currentContext(ctx, agent)).not.toContain('session-dispatch-policy')
    await fiber.dispose()
    expect(ctx.sessionProjections.getProjections(session).values.asyncDispatch).toBeUndefined()
  })
})
