import { describe, expect, it } from 'vitest'
import type { SessionOrigin } from '@deepseek-ai/dsh-session/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from '../src/client/sessions/service.ts'
import { relayChainIds, relayModelLabel, resolveRelayChain } from '../src/client/sessions/relay-chain.ts'

const sid = (id: string) => id as SessionId

function summary(
  id: string,
  updatedAt: number,
  options: {
    readonly blank?: boolean
    readonly relayFrom?: string
    readonly origin?: SessionOrigin
    readonly provider?: string
    readonly model?: string
    readonly displayName?: string
  } = {},
): SessionSummary {
  const model = options.model === undefined && options.provider === undefined
    ? undefined
    : {
      next: {
        provider: options.provider ?? 'native',
        model: options.model ?? 'm',
        displayName: options.displayName ?? 'Model',
      },
      lastUsed: null,
    }
  return {
    id: sid(id),
    title: id,
    displayTitle: id,
    running: false,
    blank: options.blank ?? false,
    updatedAt,
    retainedBy: {},
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    projectionValues: {
      ...(model === undefined ? {} : { modelSelection: model }),
      sessionListMetadata: {
        blank: options.blank ?? false,
        lastPromptAt: null,
        ...(options.relayFrom === undefined ? {} : {
          relayFromSessionId: sid(options.relayFrom),
          relayAt: updatedAt,
        }),
      },
    },
  }
}

function list(...items: readonly SessionSummary[]): SessionListState {
  return {
    ids: items.map(item => item.id),
    byId: Object.fromEntries(items.map(item => [item.id, item])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

describe('resolveRelayChain', () => {
  it('resolves one linear relay chain from every member in root-to-head order', () => {
    const sessions = list(summary('root', 1), summary('acp', 2, { relayFrom: 'root' }), summary('native', 3, { relayFrom: 'acp' }))
    const chain = resolveRelayChain(sessions, sid('acp'))
    expect(chain.root).toBe('root')
    expect(chain.head).toBe('native')
    expect(chain.members.map(member => member.id)).toEqual(['root', 'acp', 'native'])
    expect(chain.segments.map(member => member.id)).toEqual(['root', 'acp', 'native'])
    expect(chain.readOnly).toBe(false)
    expect(relayChainIds(sessions, sid('native'))).toEqual(['root', 'acp', 'native'])
  })

  it('keeps ordinary parent-child, fork, side, and subagent Sessions out of the chain', () => {
    const sessions = list(
      summary('root', 1),
      summary('fork', 2, { origin: 'rewind' }),
      summary('side', 3, { relayFrom: 'root', origin: 'side' }),
      summary('agent', 4, { relayFrom: 'root', origin: 'subagent' }),
    )
    expect(resolveRelayChain(sessions, sid('root')).members.map(member => member.id)).toEqual(['root'])
    expect(resolveRelayChain(sessions, sid('side')).members.map(member => member.id)).toEqual(['side'])
    expect(resolveRelayChain(sessions, sid('fork')).members.map(member => member.id)).toEqual(['fork'])
    expect(resolveRelayChain(sessions, sid('agent')).members.map(member => member.id)).toEqual(['agent'])
  })

  it('falls back to a single segment for branches, missing parents, and cycles', () => {
    const branch = list(
      summary('root', 1),
      summary('left', 2, { relayFrom: 'root' }),
      summary('right', 3, { relayFrom: 'root' }),
    )
    expect(resolveRelayChain(branch, sid('root')).members.map(member => member.id)).toEqual(['root'])
    expect(resolveRelayChain(branch, sid('left')).members.map(member => member.id)).toEqual(['left'])
    expect(resolveRelayChain(branch, sid('right')).members.map(member => member.id)).toEqual(['right'])

    const missing = list(summary('root', 1), summary('child', 2, { relayFrom: 'purged' }))
    expect(resolveRelayChain(missing, sid('child')).members.map(member => member.id)).toEqual(['child'])
    expect(resolveRelayChain(missing, sid('root')).members.map(member => member.id)).toEqual(['root'])

    const cycle = list(summary('a', 1, { relayFrom: 'b' }), summary('b', 2, { relayFrom: 'a' }))
    expect(resolveRelayChain(cycle, sid('a')).members.map(member => member.id)).toEqual(['a'])
    expect(resolveRelayChain(cycle, sid('b')).members.map(member => member.id)).toEqual(['b'])
  })

  it('falls back to a single segment across workspaces and invisible linked Sessions', () => {
    const sessions = list(summary('root', 1), summary('child', 2, { relayFrom: 'root' }))
    expect(resolveRelayChain(sessions, sid('child'), {
      scopeOf: id => id === 'root' ? 'one' : 'two',
    }).members.map(member => member.id)).toEqual(['child'])
    expect(resolveRelayChain(sessions, sid('child'), {
      visible: id => id !== 'root',
    }).members.map(member => member.id)).toEqual(['child'])
    expect(resolveRelayChain(sessions, sid('child'), {
      scopeOf: () => 'one',
    }).members.map(member => member.id)).toEqual(['root', 'child'])
  })

  it('keeps archived history as read-only segments, drops blank segments, and prefers the last unarchived head', () => {
    const sessions = list(
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root', blank: true }),
      summary('native', 3, { relayFrom: 'acp' }),
      summary('last', 4, { relayFrom: 'native', blank: true }),
    )
    const partial = resolveRelayChain(sessions, sid('root'), { archived: new Set([sid('root')]) })
    expect(partial.head).toBe('last')
    expect(partial.members.map(member => member.id)).toEqual(['root', 'acp', 'native', 'last'])
    expect(partial.segments.map(member => member.id)).toEqual(['root', 'native'])
    expect(partial.segments[0]?.archived).toBe(true)
    expect(partial.readOnly).toBe(false)

    const all = resolveRelayChain(sessions, sid('root'), {
      archived: new Set([sid('root'), sid('acp'), sid('native'), sid('last')]),
    })
    expect(all.readOnly).toBe(true)
    expect(all.head).toBe('last')
    expect(all.segments.map(member => member.id)).toEqual(['root', 'native'])
  })

  it('uses the last unarchived member as head when a trailing segment is archived', () => {
    const sessions = list(summary('root', 1), summary('head', 2, { relayFrom: 'root' }), summary('tail', 3, { relayFrom: 'head' }))
    const chain = resolveRelayChain(sessions, sid('root'), { archived: new Set([sid('tail')]) })
    expect(chain.head).toBe('head')
    expect(chain.segments.map(member => member.id)).toEqual(['root', 'head'])
  })
})

describe('relayModelLabel', () => {
  it('shows the model display name and engine kind', () => {
    expect(relayModelLabel(summary('api', 1, { provider: 'native', model: 'sol', displayName: 'GPT Sol' }))).toBe('GPT Sol · API')
    expect(relayModelLabel(summary('acp', 1, { provider: 'acp:agy', model: 'gemini/neon', displayName: 'Neon' }))).toBe('Neon · ACP')
    expect(relayModelLabel(summary('plain', 1))).toBeUndefined()
  })
})
