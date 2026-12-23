/**
 * Chain-level Conversation presentation over the Session Controller list.
 * Resolves one linear relay chain, retains its older segments for the mounted
 * Conversation view, folds inherited seed prefixes, and exposes per-segment
 * activity for the shared timeline.
 */
import type { Context } from '@deepseek-ai/cordis'
import { notifySubscribers, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  ISessions, SessionListState, SessionReference, SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import {
  relayModelLabel, resolveRelayChain, resolveWorkspaceRelayChain,
} from '@deepseek-ai/dsh-api-session-controller/client/relay-chain'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComposerBlocks } from '../contract/composer-blocks.ts'
import type { RelayChainPresentation, RelayChainSegmentView } from '../contract/chain.ts'
import type { UiConversation } from './assembly.ts'

/** Minimal Workspace Controller list face the chain follows. */
export interface RelayChainWorkspaces {
  readonly list: ObservableSnapshot<WorkspaceSnapshot>
}

interface ChainRecord {
  readonly requestedId: SessionId
  readonly listeners: Set<() => void>
  snapshot: RelayChainPresentation
  readonly references: Map<SessionId, SessionReference>
  readonly folded: Set<SessionId>
  readonly unsubs: Map<SessionId, () => void>
  blocked?: { readonly sessionId: SessionId; readonly reason: string } | undefined
}

function emptyPresentation(sessionId: SessionId): RelayChainPresentation {
  return {
    requestedId: sessionId,
    root: sessionId,
    head: sessionId,
    segments: [],
    active: false,
    readOnly: false,
    title: '',
    historyLoading: false,
  }
}

function sameSegments(
  left: readonly RelayChainSegmentView[],
  right: readonly RelayChainSegmentView[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] as RelayChainSegmentView
    const b = right[index] as RelayChainSegmentView
    if (a.id !== b.id || a.title !== b.title || a.modelLabel !== b.modelLabel
      || a.archived !== b.archived || a.blank !== b.blank || a.isHead !== b.isHead
      || a.isRoot !== b.isRoot || a.inheritedPrefix !== b.inheritedPrefix
      || a.reference !== b.reference) return false
  }
  return true
}

function samePresentation(left: RelayChainPresentation, right: RelayChainPresentation): boolean {
  return left.requestedId === right.requestedId
    && left.root === right.root
    && left.head === right.head
    && left.active === right.active
    && left.readOnly === right.readOnly
    && left.title === right.title
    && left.locateSegmentId === right.locateSegmentId
    && left.olderSegmentId === right.olderSegmentId
    && left.historyLoading === right.historyLoading
    && sameSegments(left.segments, right.segments)
}

function summaryTitle(summary: SessionSummary): string {
  const title = summary.title?.trim() ?? ''
  return title !== '' ? title : summary.displayTitle
}

/**
 * Owns per-Session chain presentations, retained older segment references,
 * inherited-prefix folding, and chain-level history paging.
 */
export class RelayChainController {
  private readonly records = new Map<SessionId, ChainRecord>()
  private readonly sources = new Map<SessionId, ObservableSnapshot<RelayChainPresentation>>()
  private readonly fallbacks = new Map<SessionId, RelayChainPresentation>()
  private readonly locateRequests = new Map<SessionId, SessionId>()
  private workspaces: RelayChainWorkspaces | undefined
  private updating = false
  private pendingRefresh = false
  private disposed = false
  private readonly disposeList: () => void
  private readonly disposeLocate: () => void

  /**
   * @param ctx - owning Client context.
   * @param sessions - Session Controller service.
   * @param conversation - Conversation assembly bound to each Session.
   * @param blocks - composer block registry used for an all-archived chain.
   * @param readOnlyReason - localized reason shown when the whole chain is archived.
   */
  constructor(
    ctx: Context,
    private readonly sessions: ISessions,
    private readonly conversation: UiConversation,
    private readonly blocks: ComposerBlocks,
    private readonly readOnlyReason: () => string,
  ) {
    this.disposeList = sessions.list.subscribe(() => { this.refreshAll() })
    this.disposeLocate = ctx.on('conversation/chain-locate', ({ sessionId, segmentId }) => {
      this.locate(sessionId, segmentId)
    })
  }

  /** Follow a Workspace Controller list for ownership and archive membership. */
  attachWorkspaces(workspaces: RelayChainWorkspaces): () => void {
    const previous = this.workspaces
    this.workspaces = workspaces
    const stop = workspaces.list.subscribe(() => { this.refreshAll() })
    this.refreshAll()
    return () => {
      stop()
      if (this.workspaces === workspaces) this.workspaces = previous
      this.refreshAll()
    }
  }

  /** Release every reference, subscription, and composer block owned by the controller. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.disposeList()
    this.disposeLocate()
    for (const record of [...this.records.values()]) this.releaseRecord(record)
    this.records.clear()
    this.sources.clear()
    this.fallbacks.clear()
    this.locateRequests.clear()
  }

  /**
   * Stable source for one Session's chain presentation.
   * @param sessionId - current Session scope identity.
   * @returns observable chain snapshot.
   */
  sourceFor(sessionId: SessionId): ObservableSnapshot<RelayChainPresentation> {
    const existing = this.sources.get(sessionId)
    if (existing !== undefined) return existing
    const source: ObservableSnapshot<RelayChainPresentation> = {
      getSnapshot: () => {
        const record = this.records.get(sessionId)
        if (record !== undefined) return record.snapshot
        let fallback = this.fallbacks.get(sessionId)
        if (fallback === undefined) {
          fallback = emptyPresentation(sessionId)
          this.fallbacks.set(sessionId, fallback)
        }
        return fallback
      },
      subscribe: (listener) => {
        let record = this.records.get(sessionId)
        const fresh = record === undefined
        if (record === undefined) {
          record = this.newRecord(sessionId)
          this.records.set(sessionId, record)
        }
        if (fresh) this.updateRecordExclusive(record)
        record.listeners.add(listener)
        return () => {
          record.listeners.delete(listener)
          if (record.listeners.size === 0) this.releaseRecord(record)
        }
      },
    }
    this.sources.set(sessionId, source)
    return source
  }

  /**
   * Request revealing one segment of the chain headed by `sessionId`.
   * @param sessionId - displayed chain head Session.
   * @param segmentId - older segment to locate.
   */
  locate(sessionId: SessionId, segmentId: SessionId): void {
    this.locateRequests.set(sessionId, segmentId)
    const record = this.records.get(sessionId)
    if (record !== undefined) this.refreshAll()
  }

  /**
   * Consume the pending locate request for one Session after the view reveals it.
   * @param sessionId - displayed chain head Session.
   */
  clearLocate(sessionId: SessionId): void {
    if (!this.locateRequests.delete(sessionId)) return
    if (this.records.has(sessionId)) this.refreshAll()
  }

  /**
   * Load the next older page from the oldest displayed segment with unloaded history.
   * @param sessionId - displayed chain head Session.
   * @returns completion of the page request.
   */
  async loadOlder(sessionId: SessionId): Promise<void> {
    const record = this.records.get(sessionId)
    if (record?.snapshot.active === true) {
      const target = record.snapshot.olderSegmentId
      if (target === undefined) return
      const binding = this.sessions.binding(target)
      if (binding === undefined) return
      await binding.session.loadOlder()
      return
    }
    const binding = this.sessions.binding(sessionId)
    if (binding === undefined) return
    await binding.session.loadOlder()
  }

  private newRecord(sessionId: SessionId): ChainRecord {
    return {
      requestedId: sessionId,
      listeners: new Set(),
      snapshot: emptyPresentation(sessionId),
      references: new Map(),
      folded: new Set(),
      unsubs: new Map(),
    }
  }

  /** Refresh one record outside a render pass, absorbing list changes its retention causes. */
  private updateRecordExclusive(record: ChainRecord): void {
    if (this.updating) {
      this.pendingRefresh = true
      return
    }
    this.updating = true
    try {
      do {
        this.pendingRefresh = false
        this.updateRecord(record)
      } while (this.consumePendingRefresh())
    } finally {
      this.updating = false
    }
  }

  private refreshAll(): void {
    if (this.disposed) return
    if (this.updating) {
      this.pendingRefresh = true
      return
    }
    this.updating = true
    try {
      do {
        this.pendingRefresh = false
        // The main view's retained Session drives the active chain before its
        // React render reads the hook snapshot.
        const list = this.sessions.list.getSnapshot()
        const main = Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
        if (main !== undefined && !this.records.has(main)) {
          const workspaceSnapshot = this.workspaces?.list.getSnapshot()
          const chain = workspaceSnapshot === undefined
            ? resolveRelayChain(list, main)
            : resolveWorkspaceRelayChain(
              list, workspaceSnapshot.items, workspaceSnapshot.archivedSessionIds, main,
            )
          if (chain.members.length > 1 && chain.segments.length > 0) {
            this.records.set(main, this.newRecord(main))
          }
        }
        for (const record of [...this.records.values()]) this.updateRecord(record)
        for (const record of [...this.records.values()]) {
          if (record.listeners.size === 0 && record.requestedId !== main) this.releaseRecord(record)
        }
      } while (this.consumePendingRefresh())
    } finally {
      this.updating = false
    }
  }

  private consumePendingRefresh(): boolean {
    const pending = this.pendingRefresh
    this.pendingRefresh = false
    return pending
  }

  private updateRecord(record: ChainRecord): void {
    if (this.disposed) return
    const list = this.sessions.list.getSnapshot()
    const workspaceSnapshot = this.workspaces?.list.getSnapshot()
    const chain = workspaceSnapshot === undefined
      ? resolveRelayChain(list, record.requestedId)
      : resolveWorkspaceRelayChain(
        list, workspaceSnapshot.items, workspaceSnapshot.archivedSessionIds, record.requestedId,
      )
    const active = chain.members.length > 1 && chain.segments.length > 0
    const next = active
      ? this.activePresentation(record, list, chain, active)
      : this.inactivePresentation(record, list, chain)
    if (!samePresentation(record.snapshot, next)) {
      record.snapshot = next
      notifySubscribers(record.listeners, '[ui-conversation] relay chain')
    }
  }

  private activePresentation(
    record: ChainRecord,
    list: SessionListState,
    chain: ReturnType<typeof resolveRelayChain>,
    active: boolean,
  ): RelayChainPresentation {
    const displayIds = chain.segments.map(member => member.id)
    const memberIds = new Set(chain.members.map(member => member.id))
    // Retain every displayed segment outside the current Session scope. The
    // current scope already holds its own main-view reference.
    for (const id of displayIds) {
      if (id === record.requestedId) continue
      if (record.references.has(id)) continue
      try {
        record.references.set(id, this.sessions.retain(id, {
          source: 'relayChain',
          facets: { conversation: true },
        }))
      } catch (_error: unknown) {
        // An inaccessible segment falls back to the single-Session path.
        this.releaseInactive(record)
        return this.inactivePresentation(record, list, chain)
      }
    }
    for (const [id, reference] of [...record.references]) {
      if (displayIds.includes(id)) continue
      reference.release()
      record.references.delete(id)
    }
    // Fold the inherited prefix of every non-root segment whose relay source
    // is still part of this chain; unseeded segments have no inherited marker,
    // so the fold leaves their history untouched.
    const shouldFold = new Set<SessionId>()
    for (const member of chain.segments) {
      if (member.id === chain.root) continue
      if (member.relayFromSessionId === undefined || !memberIds.has(member.relayFromSessionId)) continue
      shouldFold.add(member.id)
    }
    for (const id of shouldFold) {
      if (record.folded.has(id) || !this.sessions.binding(id)) continue
      try {
        this.conversation.binding(id).setInheritedHistoryFolded(true, { hideMarker: true })
        record.folded.add(id)
      } catch (_error: unknown) {
        // A binding that cannot fold keeps its loaded history visible.
      }
    }
    for (const id of [...record.folded]) {
      if (shouldFold.has(id)) continue
      this.resetFold(record, id)
    }
    // All-archived chains keep the composer inert.
    if (chain.readOnly) this.setBlock(record, record.requestedId)
    else this.clearBlock(record)
    // Track each segment's paging state and inherited-fold result.
    this.syncSubscriptions(record, displayIds)
    let olderSegmentId: SessionId | undefined
    let historyLoading = false
    for (const member of chain.segments) {
      const binding = this.sessions.binding(member.id)
      if (binding === undefined) continue
      const snapshot = binding.session.getSnapshot()
      const loading = snapshot.loadingOlder || snapshot.historyLoadStatus === 'loading'
        || snapshot.historyLoadStatus === 'pendingConsumption'
      if (loading) historyLoading = true
      let folded = false
      try {
        folded = this.conversation.binding(member.id).snapshot.getSnapshot().inheritedHistoryFolded === true
      } catch (_error: unknown) {
        folded = false
      }
      if (olderSegmentId === undefined && !folded && snapshot.hasMore) olderSegmentId = member.id
    }
    const segments: RelayChainSegmentView[] = chain.segments.map((member) => {
      const title = summaryTitle(member.summary)
      const label = relayModelLabel(member.summary)
      const reference = member.id === record.requestedId ? undefined : record.references.get(member.id)
      return {
        id: member.id,
        title,
        ...(label === undefined ? {} : { modelLabel: label }),
        archived: member.archived,
        blank: member.blank,
        isHead: member.id === chain.head,
        isRoot: member.id === chain.root,
        inheritedPrefix: shouldFold.has(member.id),
        ...(reference === undefined ? {} : { reference }),
      }
    })
    let title = ''
    for (let index = chain.members.length - 1; index >= 0; index -= 1) {
      const member = chain.members[index]
      if (member === undefined) continue
      const candidate = member.summary.title?.trim() ?? ''
      if (candidate !== '') {
        title = candidate
        break
      }
    }
    if (title === '') {
      const headSummary = list.byId[chain.head]
      title = headSummary === undefined ? chain.head : summaryTitle(headSummary)
    }
    const locateSegmentId = this.locateRequests.get(record.requestedId)
    return {
      requestedId: record.requestedId,
      root: chain.root,
      head: chain.head,
      segments,
      active,
      readOnly: chain.readOnly,
      title,
      ...(locateSegmentId === undefined ? {} : { locateSegmentId }),
      ...(olderSegmentId === undefined ? {} : { olderSegmentId }),
      historyLoading,
    }
  }

  private inactivePresentation(
    record: ChainRecord,
    list: SessionListState,
    chain: ReturnType<typeof resolveRelayChain>,
  ): RelayChainPresentation {
    this.releaseInactive(record)
    const summary = list.byId[record.requestedId]
    const title = summary === undefined ? '' : summaryTitle(summary)
    return {
      requestedId: record.requestedId,
      root: chain.root,
      head: chain.head,
      segments: [],
      active: false,
      readOnly: chain.readOnly,
      title,
      historyLoading: false,
    }
  }

  /** Release references, folds, subscriptions, and blocks for an inactive or released chain. */
  private releaseInactive(record: ChainRecord): void {
    for (const [, reference] of record.references) reference.release()
    record.references.clear()
    for (const id of [...record.folded]) this.resetFold(record, id)
    for (const stop of record.unsubs.values()) stop()
    record.unsubs.clear()
    this.clearBlock(record)
  }

  private releaseRecord(record: ChainRecord): void {
    if (this.records.get(record.requestedId) !== record) return
    this.records.delete(record.requestedId)
    this.releaseInactive(record)
    record.listeners.clear()
  }

  private resetFold(record: ChainRecord, id: SessionId): void {
    record.folded.delete(id)
    if (!this.sessions.binding(id)) return
    try {
      this.conversation.binding(id).setInheritedHistoryFolded(false)
    } catch (_error: unknown) {
      // The Session scope ended before the fold could be cleared.
    }
  }

  private syncSubscriptions(record: ChainRecord, displayIds: readonly SessionId[]): void {
    for (const [id, stop] of [...record.unsubs]) {
      if (displayIds.includes(id)) continue
      stop()
      record.unsubs.delete(id)
    }
    for (const id of displayIds) {
      if (record.unsubs.has(id)) continue
      const binding = this.sessions.binding(id)
      if (binding === undefined) continue
      const onChange = (): void => { this.refreshAll() }
      const stops = [binding.session.subscribe(onChange)]
      try {
        stops.push(this.conversation.binding(id).snapshot.subscribe(onChange))
      } catch (_error: unknown) {
        // A missing Conversation binding still tracks its Session snapshot.
      }
      record.unsubs.set(id, () => { for (const stop of stops) stop() })
    }
  }

  private setBlock(record: ChainRecord, sessionId: SessionId): void {
    const reason = this.readOnlyReason()
    if (record.blocked?.sessionId === sessionId && record.blocked.reason === reason) return
    this.clearBlock(record)
    this.blocks.set(sessionId, { reason })
    record.blocked = { sessionId, reason }
  }

  private clearBlock(record: ChainRecord): void {
    const blocked = record.blocked
    if (blocked === undefined) return
    record.blocked = undefined
    if (this.blocks.storeFor(blocked.sessionId).getSnapshot()?.reason === blocked.reason) {
      this.blocks.set(blocked.sessionId, undefined)
    }
  }
}
