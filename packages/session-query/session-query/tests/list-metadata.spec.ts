/** Session-list metadata is registered and read through the query service lifecycle. */

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { buildForkSeed, SessionId, SessionLogOffset, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, onTestFinished } from 'vitest'
import { TestSessionQueryEngine } from './test-service.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:acp/relay': { sourceSessionId: SessionId }
    'plugin:acp/session-bound': { sourceSessionId?: SessionId }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    handoff: { kind: 'handoff'; form: 'digest' }
  }
}

async function setup() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  return ctx
}

function prompt(session: Session) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Continue the task.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

describe('Session-list metadata', () => {
  it('tracks human prompts and turns while preserving unchanged state references', async () => {
    const ctx = await setup()
    await ctx.plugin(TestSessionQueryEngine)
    const read = (session: Session) => ctx.sessionQuery.getListMetadata(session)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('list-metadata-prompt-tracking') })
    const initial = read(session)
    expect(initial).toEqual({ blank: true, lastPromptAt: null })

    session.append('session/title', { title: 'Task', messageSeqs: [], source: { kind: 'user' } })
    expect(read(session)).toBe(initial)
    const first = prompt(session)
    expect(read(session)).toEqual({ blank: true, lastPromptAt: first.time })
    session.append('turn/start', { turn: 1 })
    const active = read(session)
    expect(active).toEqual({ blank: false, lastPromptAt: first.time })
    session.append('turn/start', { turn: 2 })
    expect(read(session)).toBe(active)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Context refresh.' }],
      source: { kind: 'system-prompt' },
    }), { surfaceOp: 'append' })
    expect(read(session)).toBe(active)
    const latest = prompt(session)
    expect(read(session)).toEqual({ blank: false, lastPromptAt: latest.time })
    expect(ctx.sessionProjections.snapshot(session).values.sessionListMetadata).toEqual(read(session))
    expect(ctx.sessionProjections.checkpoint(session).sessionListMetadata?.ver).toBe(2)
  })

  it('publishes a pending legacy digest and replays it from a previous-version checkpoint', async () => {
    const ctx = await setup()
    await ctx.plugin(TestSessionQueryEngine)
    const session = await createLiveSession(ctx, { id: SessionId('api-tail') })
    const updates: unknown[] = []
    ctx.sessionProjections.onChanged((_session, key, value) => {
      if (key === 'sessionListMetadata') updates.push(value)
    })
    const source = SessionId('session-source-acp')
    const queued = session.append('agent/inbox/spliced', {
      target: 'next-step', start: 0, inserted: [createUserMessage({
        source: { kind: 'handoff', form: 'digest' },
        content: [{ type: 'text', text: [
          '【会话续跑交接摘要】当前会话已切回原生模型。以下是来源 ACP 会话的交接信息。',
          `- 来源会话：${source}；可见消息 1 条 / 4 字符`,
        ].join('\n') }],
      })],
    })
    const metadata = { blank: true, lastPromptAt: null, relayFromSessionId: source, relayAt: queued.time }
    expect(updates).toEqual([metadata])
    expect(ctx.sessionQuery.getListMetadata(session)).toEqual(metadata)

    const v1 = { sessionListMetadata: { ver: 1, seq: queued.seq, val: { blank: true, lastPromptAt: null } } }
    expect(ctx.sessionProjections.viewCheckpoint(v1, ['sessionListMetadata']).sessionListMetadata)
      .toEqual({ blank: true, lastPromptAt: null })
    const { snapshot, checkpoint } = ctx.sessionProjections.restore(
      v1, session.snapshotEvents(), SessionLogOffset(0), session.header, session.inheritedEventCount,
    )
    expect(snapshot.values.sessionListMetadata).toEqual(metadata)
    expect(ctx.sessionProjections.viewCheckpoint(checkpoint, ['sessionListMetadata']).sessionListMetadata).toEqual(metadata)
  })

  it('uses explicit owned ACP records and excludes inherited records from forks and subagents', async () => {
    const ctx = await setup()
    await ctx.plugin(TestSessionQueryEngine)
    const root = SessionId('api-root')
    const acp = await createLiveSession(ctx, { id: SessionId('acp-middle') })
    const recordSeq = appendPluginRecord(acp, 'plugin:acp/session-bound', { sourceSessionId: root })
    expect(ctx.sessionQuery.getListMetadata(acp)).toMatchObject({ relayFromSessionId: root, relayAt: acp.eventAt(recordSeq)?.time })

    const seed = buildForkSeed(acp.snapshotEvents(), recordSeq)
    const inheritedEventCount = SessionLogOffset(recordSeq + 1)
    for (const origin of [undefined, 'subagent'] as const) {
      const child = await createLiveSession(ctx, {
        id: SessionId(`child-${origin ?? 'fork'}`),
        meta: { isSeeded: true, parentSession: acp.id, ...origin === undefined ? {} : { origin } },
        seed, inheritedEventCount,
      })
      expect(ctx.sessionQuery.getListMetadata(child)).not.toHaveProperty('relayFromSessionId')
    }
  })

  it('recognizes the historical seeded ACP setup when a peer copy dropped the binding record', async () => {
    const ctx = await setup()
    await ctx.plugin(TestSessionQueryEngine)
    const root = await createLiveSession(ctx, { id: SessionId('historical-api-root') })
    prompt(root)
    const acp = await createLiveSession(ctx, {
      id: SessionId('historical-acp'), meta: { isSeeded: true, parentSession: root.id },
      seed: buildForkSeed(root.snapshotEvents(), SessionSeq(0)), inheritedEventCount: SessionLogOffset(1),
    })
    const confirmed = { execution: 'acp', provider: 'acp:agy', model: 'engine-model', displayName: 'Engine Model' } as const
    acp.append('execution/model-confirmed', confirmed)
    expect(ctx.sessionQuery.getListMetadata(acp)).not.toHaveProperty('relayFromSessionId')
    acp.append('execution/bound', { execution: 'acp' })
    const event = acp.append('execution/model-confirmed', confirmed)
    expect(ctx.sessionQuery.getListMetadata(acp)).toMatchObject({ relayFromSessionId: root.id, relayAt: event.time })

    const explicit = appendPluginRecord(acp, 'plugin:acp/relay', { sourceSessionId: SessionId('verified-root') })
    expect(ctx.sessionQuery.getListMetadata(acp)).toMatchObject({
      relayFromSessionId: SessionId('verified-root'), relayAt: acp.eventAt(explicit)?.time,
    })
  })

  it('releases the projection registration when the query service is disposed', async () => {
    const ctx = await setup()
    const fiber = await ctx.plugin(TestSessionQueryEngine)
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('list-metadata-released-registration') })
    session.append('turn/start', { turn: 1 })
    expect(ctx.sessionProjections.snapshot(session).values.sessionListMetadata)
      .toEqual({ blank: false, lastPromptAt: null })

    await fiber.dispose()
    expect(ctx.sessionProjections.snapshot(session).values).not.toHaveProperty('sessionListMetadata')
  })

  it('folds existing live history when the query service starts', async () => {
    const ctx = await setup()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('list-metadata-existing-history') })
    session.append('turn/start', { turn: 1 })
    const event = prompt(session)
    await ctx.plugin(TestSessionQueryEngine)
    expect(ctx.sessionQuery.getListMetadata(session)).toEqual({ blank: false, lastPromptAt: event.time })
  })
})
