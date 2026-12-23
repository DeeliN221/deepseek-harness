import { describe, expect, it, vi } from 'vitest'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSnapshot, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { Context } from '@deepseek-ai/cordis'
import type { ConversationSnapshot } from '../src/client/contract/snapshot.ts'
import { RelayChainController } from '../src/client/conversation/relay-chain.ts'
import { ComposerBlockRegistry } from '../src/client/input/blocks.ts'

const sid = (id: string) => id as SessionId
const wid = (id: string) => id as never

function summary(
  id: string,
  updatedAt: number,
  options: { readonly relayFrom?: string; readonly blank?: boolean } = {},
): SessionSummary {
  return {
    id: sid(id),
    title: id,
    displayTitle: id,
    running: false,
    blank: options.blank ?? false,
    updatedAt,
    retainedBy: {},
    projectionValues: {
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

function listState(items: readonly SessionSummary[]): SessionListState {
  return {
    ids: items.map(item => item.id),
    byId: Object.fromEntries(items.map(item => [item.id, item])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function workspace(id: string, sessionIds: readonly string[]): WorkspaceView {
  return {
    workspaceId: wid(id), path: `/projects/${id}`, title: id,
    sessionIds: sessionIds.map(sid), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function workspaceState(
  items: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[] = [],
): WorkspaceSnapshot {
  return {
    items, archivedSessionIds, pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
  }
}

interface SessionDouble {
  readonly snapshot: SnapshotStore<ReturnType<typeof sessionSnapshot>>
  readonly loadOlder: ReturnType<typeof vi.fn>
  readonly face: { getSnapshot(): ReturnType<typeof sessionSnapshot>; subscribe(fn: () => void): () => void; loadOlder(): Promise<void> }
  readonly binding: unknown
}

interface ConversationDouble {
  readonly snapshot: SnapshotStore<ConversationSnapshot>
  readonly setInheritedHistoryFolded: ReturnType<typeof vi.fn>
}

function setup(items: readonly SessionSummary[], options: {
  readonly archived?: readonly string[]
  readonly workspaces?: readonly WorkspaceView[]
  readonly failRetain?: SessionId
  readonly seeded?: readonly string[]
} = {}) {
  const seeded = new Set((options.seeded ?? []).map(sid))
  const list = createSnapshotStore<SessionListState>(listState(items))
  const sessions = new Map<SessionId, SessionDouble>()
  const conversations = new Map<SessionId, ConversationDouble>()
  const references: { id: SessionId; release: ReturnType<typeof vi.fn> }[] = []
  const ctx = new Context()
  const sessionFor = (id: SessionId): SessionDouble => {
    const existing = sessions.get(id)
    if (existing !== undefined) return existing
    const snapshot = createSnapshotStore({
      ...sessionSnapshot(id),
      hasMore: false,
      loadingOlder: false,
      historyLoadStatus: 'idle' as const,
    })
    const loadOlder = vi.fn(async () => {})
    const face = {
      getSnapshot: () => snapshot.getSnapshot(),
      subscribe: (fn: () => void) => snapshot.subscribe(fn),
      loadOlder,
    }
    const binding = { sessionId: id, session: face as never, eventSource: {} as never, ctx: ctx as never }
    const value: SessionDouble = { snapshot, loadOlder, face, binding }
    sessions.set(id, value)
    return value
  }
  const conversationFor = (id: SessionId): ConversationDouble => {
    const existing = conversations.get(id)
    if (existing !== undefined) return existing
    const snapshot = createSnapshotStore<ConversationSnapshot>({
      views: { get: () => undefined, grouped: () => undefined },
      activeTargets: new Set(),
      historyPageIds: [],
      inheritedHistoryFolded: false,
    })
    const fold = vi.fn((folded: boolean, foldOptions?: { readonly hideMarker?: boolean }) => {
      const current = snapshot.getSnapshot()
      snapshot.set({
        ...current,
        inheritedHistoryFolded: folded && seeded.has(id) && (foldOptions?.hideMarker === true || current.inheritedHistoryFolded === true),
      })
    })
    const face = { snapshot, setInheritedHistoryFolded: fold }
    conversations.set(id, face)
    return face
  }
  const sessionsService = {
    list,
    retain: vi.fn((target: SessionId, _retainOptions: unknown) => {
      if (options.failRetain === target) throw new Error('inaccessible')
      const session = sessionFor(target)
      const release = vi.fn()
      references.push({ id: target, release })
      return {
        sessionId: target,
        binding: session.binding,
        ready: Promise.resolve(session.binding),
        release,
        [Symbol.dispose]: release,
      } as never
    }),
    binding: (id: SessionId) => sessionFor(id).binding,
    retainInfo: () => createSnapshotStore({ referenceCount: 1, retainedBy: {} }),
  }
  const conversation = {
    binding: (id: SessionId) => conversationFor(id),
  } as never
  const blocks = new ComposerBlockRegistry()
  const workspaces = createSnapshotStore(workspaceState(options.workspaces ?? [], (options.archived ?? []).map(sid)))
  const controller = new RelayChainController(
    ctx, sessionsService as never, conversation, blocks, () => 'archived read only',
  )
  controller.attachWorkspaces({ list: workspaces })
  return {
    controller, list, sessionsService, blocks, workspaces, sessionFor, conversationFor, references,
  }
}

describe('RelayChainController', () => {
  it('builds one chain, retains older segments, folds inherited prefixes, and releases on unmount', () => {
    const b = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
      summary('native', 3, { relayFrom: 'acp' }),
    ], { workspaces: [workspace('one', ['root', 'acp', 'native'])] })
    const source = b.controller.sourceFor(sid('native'))
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)
    const snapshot = source.getSnapshot()
    expect(snapshot.active).toBe(true)
    expect(snapshot.root).toBe('root')
    expect(snapshot.head).toBe('native')
    expect(snapshot.segments.map(segment => segment.id)).toEqual(['root', 'acp', 'native'])
    expect(snapshot.segments.map(segment => segment.inheritedPrefix)).toEqual([false, true, true])
    expect(snapshot.segments[0]?.reference).toBeDefined()
    expect(snapshot.segments[1]?.reference).toBeDefined()
    expect(snapshot.segments[2]?.reference).toBeUndefined()
    expect(b.sessionsService.retain.mock.calls.map(call => call[0])).toEqual(['root', 'acp'])
    expect(b.sessionsService.retain).toHaveBeenCalledWith('root', expect.objectContaining({
      source: 'relayChain', facets: { conversation: true },
    }))
    expect(b.conversationFor(sid('root')).setInheritedHistoryFolded).not.toHaveBeenCalled()
    expect(b.conversationFor(sid('acp')).setInheritedHistoryFolded).toHaveBeenCalledWith(true, { hideMarker: true })
    expect(b.conversationFor(sid('native')).setInheritedHistoryFolded).toHaveBeenCalledWith(true, { hideMarker: true })

    const rootReference = b.references.find(reference => reference.id === 'root')
    const acpReference = b.references.find(reference => reference.id === 'acp')
    unsubscribe()
    expect(rootReference?.release).toHaveBeenCalledOnce()
    expect(acpReference?.release).toHaveBeenCalledOnce()
    expect(b.conversationFor(sid('acp')).setInheritedHistoryFolded).toHaveBeenLastCalledWith(false)
    expect(b.conversationFor(sid('native')).setInheritedHistoryFolded).toHaveBeenLastCalledWith(false)
  })

  it('pages from the oldest segment with unloaded history that is not folded', async () => {
    const b = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
      summary('native', 3, { relayFrom: 'acp' }),
    ], { workspaces: [workspace('one', ['root', 'acp', 'native'])] })
    const source = b.controller.sourceFor(sid('native'))
    source.subscribe(() => {})
    const root = b.sessionFor(sid('root'))
    const native = b.sessionFor(sid('native'))
    root.snapshot.set({ ...root.snapshot.getSnapshot(), hasMore: true })
    native.snapshot.set({ ...native.snapshot.getSnapshot(), hasMore: true })
    expect(source.getSnapshot().olderSegmentId).toBe('root')
    await b.controller.loadOlder(sid('native'))
    expect(root.loadOlder).toHaveBeenCalledOnce()
    expect(native.loadOlder).not.toHaveBeenCalled()

    // A segment whose inherited prefix is folded never pages the hidden copy.
    b.conversationFor(sid('root')).snapshot.set({
      ...b.conversationFor(sid('root')).snapshot.getSnapshot(), inheritedHistoryFolded: true,
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(source.getSnapshot().olderSegmentId).toBe('native')
    await b.controller.loadOlder(sid('native'))
    expect(native.loadOlder).toHaveBeenCalledOnce()
  })

  it('tracks a locate request until the view acknowledges it', () => {
    const b = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
      summary('native', 3, { relayFrom: 'acp' }),
    ], { workspaces: [workspace('one', ['root', 'acp', 'native'])] })
    const source = b.controller.sourceFor(sid('native'))
    const listener = vi.fn()
    source.subscribe(listener)
    b.controller.locate(sid('native'), sid('root'))
    expect(source.getSnapshot().locateSegmentId).toBe('root')
    expect(listener).toHaveBeenCalled()
    b.controller.clearLocate(sid('native'))
    expect(source.getSnapshot().locateSegmentId).toBeUndefined()
  })

  it('blocks the composer for an all-archived chain and clears the block when history becomes writable', () => {
    const b = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
    ], {
      archived: ['root', 'acp'],
      workspaces: [workspace('one', ['root', 'acp'])],
    })
    const source = b.controller.sourceFor(sid('acp'))
    source.subscribe(() => {})
    expect(source.getSnapshot().readOnly).toBe(true)
    expect(b.blocks.storeFor(sid('acp')).getSnapshot()).toEqual({ reason: 'archived read only' })
    expect(source.getSnapshot().segments.map(segment => segment.archived)).toEqual([true, true])

    b.workspaces.set(workspaceState([workspace('one', ['root', 'acp'])], [sid('root')]))
    expect(source.getSnapshot().readOnly).toBe(false)
    expect(source.getSnapshot().head).toBe('acp')
    expect(b.blocks.storeFor(sid('acp')).getSnapshot()).toBeUndefined()
  })

  it('falls back to the single-Session path when an older segment cannot be retained or crosses workspaces', () => {
    const failing = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
    ], { workspaces: [workspace('one', ['root', 'acp'])], failRetain: sid('root') })
    const source = failing.controller.sourceFor(sid('acp'))
    source.subscribe(() => {})
    expect(source.getSnapshot().active).toBe(false)
    expect(source.getSnapshot().segments).toEqual([])
    expect(failing.references).toEqual([])

    const cross = setup([
      summary('root', 1),
      summary('acp', 2, { relayFrom: 'root' }),
    ], { workspaces: [workspace('one', ['root']), workspace('two', ['acp'])] })
    const crossSource = cross.controller.sourceFor(sid('acp'))
    crossSource.subscribe(() => {})
    expect(crossSource.getSnapshot().active).toBe(false)
  })
})
