/**
 * Derives the workspace browser tree from caller-projected Workspace and
 * Session order. Unassigned Sessions trail under Ungrouped; only the selected
 * blank Session remains visible.
 */
import {
  type SessionListState, type SessionSearchResultItem, type SessionSummary,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { selectChildSessionDetails, selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  SessionStatusSnapshot,
} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TextSearchIndex, type SearchKeys } from '@deepseek-ai/dsh-util-text-search'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'

/** Group key for Sessions outside every Workspace. */
export const UNGROUPED_KEY = ''

/**
 * Resolve the Workspace browser group that owns one Session.
 * @param workspaces - authoritative Workspace membership.
 * @param sessionId - Session whose browser group is required.
 * @returns owning Workspace id, or {@link UNGROUPED_KEY} when no Workspace accounts for it.
 */
export function owningGroupKey(
  workspaces: readonly WorkspaceView[],
  sessionId: SessionId,
): string {
  return (workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    ?.workspaceId as string | undefined) ?? UNGROUPED_KEY
}

/** Pending interaction kinds with dedicated Workspace-row presentation. */
export type SessionPendingInteractionStatus = 'approval' | 'plan-review' | 'question'
type SessionStatuses = SessionStatusSnapshot

/**
 * Resolve the browser row that represents the main view's Session.
 * @param list - sessions list snapshot; `mainView` retention marks the viewed Session.
 * @returns the viewed Session, or, for a subagent or side Session, the first ancestor of neither origin reached
 *   through `list`; a missing parent or a lineage cycle stops at the last such Session reached.
 */
export function currentRowSessionId(list: SessionListState): SessionId | undefined {
  let session = Object.values(list.byId).find(row => (row.retainedBy.mainView ?? 0) > 0)
  const seen = new Set<SessionId>()
  while ((session?.origin === 'subagent' || session?.origin === 'side') && session.parentId !== undefined && !seen.has(session.id)) {
    seen.add(session.id)
    const parent: SessionSummary | undefined = list.byId[session.parentId]
    if (parent === undefined) break
    session = parent
  }
  return session?.id
}

/**
 * Resolve every Session one conversation row groups as a model-switch chain:
 * the Session, each predecessor it relays from, and each later segment of the
 * same chain.
 * @param list - sessions list snapshot whose metadata records the relay links.
 * @param sessionId - Session whose chain is required.
 * @returns the chain root first, then later segments oldest first; a Session
 *   outside a chain is returned alone.
 */
export function relayChainIds(list: SessionListState, sessionId: SessionId): SessionId[] {
  // A link to a Session this snapshot does not hold cannot be archived or
  // opened from the row, so it ends the chain instead of extending it.
  const relayOf = (id: SessionId): SessionId | undefined => {
    const parent = list.byId[id]?.projectionValues?.sessionListMetadata?.relayFromSessionId
    return parent === undefined || list.byId[parent] === undefined ? undefined : parent
  }
  const children = new Map<SessionId, SessionId[]>()
  for (const summary of Object.values(list.byId)) {
    const parent = relayOf(summary.id)
    if (parent === undefined || parent === summary.id) continue
    const siblings = children.get(parent)
    if (siblings === undefined) children.set(parent, [summary.id])
    else siblings.push(summary.id)
  }
  // Walk to the chain root: a segment row stands for the conversation it belongs to.
  let root = sessionId
  const lineage = new Set<SessionId>([root])
  for (let parent = relayOf(root); parent !== undefined && !lineage.has(parent); parent = relayOf(root)) {
    root = parent
    lineage.add(root)
  }
  // Breadth first: appending while iterating visits each later segment of the chain once.
  const chain: SessionId[] = [root]
  const seen = new Set<SessionId>(chain)
  for (const id of chain) {
    const later = [...(children.get(id) ?? [])]
    later.sort((left, right) => (list.byId[left]?.updatedAt ?? 0) - (list.byId[right]?.updatedAt ?? 0))
    for (const child of later) {
      if (seen.has(child)) continue
      seen.add(child)
      chain.push(child)
    }
  }
  return chain
}

/** One top-level session row in a group or the flat list. */
export interface SessionNode {
  id: SessionId
  /** Stored title, or empty; the renderer localizes blank and unnamed row labels. */
  title: string
  /** The provisional blank session (renderer shows the localized New Session title). */
  blank: boolean
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Host-confirmed unread completion or explicit unread mark. */
  completed: boolean
  /** Latest unread completion ended with an execution error. */
  failed: boolean
  /** In the registry-global pin set: leads its section, reorderable only among pinned rows. */
  pinned: boolean
  /** In the registry-global archive set: shown grayed in place and not openable. */
  archived: boolean
  updatedAt: number
  /** Workspace root the Session works in; absent when the Host reports none or an empty path. */
  cwd?: string
  /** Pending decisions across this row, its model segments and descendants. */
  pendingCount?: number
  /** Latest model and recorded checkout for a nested conversation. */
  childModel?: string
  worktreeBranch?: string
  /** Task and subagent Sessions belonging to this conversation. */
  children?: readonly SessionNode[]
  /** Model for a session segment, shown only within a switch chain. */
  relayModel?: string
  relay?: {
    readonly currentId: SessionId
    readonly segments: readonly SessionNode[]
  }
}

/** Session order selected by the Workspace browser. */
export type SessionOrderBy = 'manual' | 'updated'

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  /** Group key: the workspace id or {@link UNGROUPED_KEY}. */
  key: string
  /** Backing Workspace id; absent only for the ungrouped bucket. */
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  /** Workspace creation time (epoch ms); absent only for the ungrouped bucket. */
  createdAt: number | undefined
  label: string
  /** Total visible sessions in the group. */
  sessionCount: number
  expanded: boolean
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[]
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  id: SessionId
  title: string
  workspace: string
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus
  running: boolean
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number
  /** Host-confirmed unread completion or explicit unread mark. */
  completed: boolean
  /** Latest unread completion ended with an execution error. */
  failed: boolean
  /** In the registry-global archive set: shown grayed and not openable. */
  archived: boolean
  snippet?: string
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[]
  hasMore: boolean
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  expandedGroups: readonly string[]
  /** Browser-local order for Sessions without a backing Workspace account. */
  ungroupedOrder?: readonly string[]
  /** Daily-tree Workspaces tucked away by the user; their rows and Sessions stay intact. */
  hiddenWorkspaceIds?: readonly string[]
  /** Reveal tucked-away Workspaces (restore path) instead of filtering them out. */
  showHiddenWorkspaces?: boolean
}

interface Group {
  key: string
  workspaceId: WorkspaceId | undefined
  cwd: string | undefined
  createdAt: number | undefined
  label: string
  sessions: SessionSummary[]
}

/**
 * Directory display label: basename of the path (both separators accepted).
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or an empty ungrouped marker.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === '') return ''
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * Project known account members by current Session recency.
 * @param sessionIds - authoritative account membership.
 * @param summaries - current Session summaries; members without a summary are omitted until it arrives.
 * @returns known members newest first, with Session identity as the deterministic tie-break.
 */
export function orderByRecency(
  sessionIds: readonly SessionId[],
  summaries: SessionListState['byId'],
): SessionId[] {
  return sessionIds.flatMap((id) => {
    const summary = summaries[id]
    if (summary === undefined) return []
    return [{ id, rank: summary.updatedAt }]
  })
    .sort((a, b) => {
      if (a.rank !== b.rank) return b.rank - a.rank
      return a.id < b.id ? -1 : 1
    })
    .map(member => member.id)
}

/**
 * Reconcile a browser-local manual order with current account membership.
 * Saved entries retain their relative order; new ordinary members follow them by recency.
 * @param memberIds - authoritative account membership.
 * @param savedOrder - previously saved browser-local order.
 * @param summaries - current Session metadata; unknown new members wait for their summaries.
 * @param rowState - global pin and archive membership; only account members can supplement the order.
 * @returns saved relative positions plus missing members ordered by pin, recency, and archive status.
 */
export function reconcileManualOrder(
  memberIds: readonly SessionId[],
  savedOrder: readonly string[] | undefined,
  summaries: SessionListState['byId'],
  rowState?: Pick<SessionRowState, 'pinnedSessionIds' | 'archivedSessionIds'>,
): SessionId[] {
  const members = new Map(memberIds.map(id => [id as string, id]))
  const included = new Set<string>()
  const ordered: SessionId[] = []
  for (const key of savedOrder ?? []) {
    const id = members.get(key)
    if (id === undefined || included.has(key)) continue
    ordered.push(id)
    included.add(key)
  }
  const archived = new Set(rowState?.archivedSessionIds)
  const pins: SessionId[] = []
  for (const sessionId of rowState?.pinnedSessionIds ?? []) {
    const id = members.get(sessionId)
    if (id === undefined || included.has(id) || archived.has(id) || summaries[id] === undefined) continue
    pins.push(id)
    included.add(id)
  }
  const ordinary: SessionId[] = []
  const archives: SessionId[] = []
  for (const id of orderByRecency([...members.values()].filter(id => !included.has(id)), summaries)) {
    if (archived.has(id)) archives.push(id)
    else ordinary.push(id)
  }
  return [...pins, ...ordered, ...ordinary, ...archives]
}

/**
 * Keep the selected provisional New Session ahead of either base order.
 * @param order - recency or reconciled manual order.
 * @param currentBlank - selected blank Session in this account, when present.
 * @returns a copy with the selected blank first and no duplicate slot.
 */
export function pinCurrentBlank(
  order: readonly SessionId[],
  currentBlank: SessionId | undefined,
): SessionId[] {
  if (currentBlank === undefined) return [...order]
  return [currentBlank, ...order.filter(id => id !== currentBlank)]
}

/**
 * Archived-row visibility choice: the default hides archived rows, `show`
 * mixes them into their kept slots, and `only` restricts the view (and
 * search) to archived rows.
 */
export type ArchivedFilter = 'default' | 'show' | 'only'

/**
 * Ordinary sessions are visible; blank placeholders require selection, while
 * an explicit model-switch segment remains visible until archived. Subagent children use their parent header catalog, and side
 * conversations open from their source Session's right Sidebar; archived
 * sessions follow the archived filter, while their accounting slots remain
 * either way so unarchiving restores position.
 */
function sessionVisible(
  session: SessionSummary,
  current: SessionId | undefined,
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
): boolean {
  if (session.origin === 'subagent' || session.origin === 'side') return false
  const isRelay = session.projectionValues?.sessionListMetadata?.relayFromSessionId !== undefined
  if (session.blank && session.id !== current && !isRelay) return false
  switch (archivedFilter) {
    case 'default':
      return !archived.has(session.id)
    case 'show':
      return true
    case 'only':
      return archived.has(session.id)
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter)
  }
}

/** Registry-global row state consumed by every tree derivation. */
export interface SessionRowState {
  /** Registry-global pin ids; pinned rows lead their section in the local order. */
  pinnedSessionIds: readonly SessionId[]
  /** Archive set; members keep their slots and show grayed while visible. */
  archivedSessionIds: readonly SessionId[]
  /** Archived-row visibility choice applied to lists and search alike. */
  archivedFilter: ArchivedFilter
}

/**
 * Keep the visible New Session placeholder first, then partition pinned and
 * ordinary rows without changing either partition's caller order.
 */
function sectionMembers(
  members: readonly SessionSummary[],
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionSummary[] {
  const placeholders: SessionSummary[] = []
  const leading: SessionSummary[] = []
  const rest: SessionSummary[] = []
  for (const member of members) {
    if (member.blank && member.projectionValues?.sessionListMetadata?.relayFromSessionId === undefined) placeholders.push(member)
    else if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member)
    else rest.push(member)
  }
  return [...placeholders, ...leading, ...rest]
}

/**
 * A blank session is the selected Workspace's provisional New Session row;
 * its canonical title never enters search (blank rows are query-excluded)
 * and the renderer localizes its display label. Unnamed history also yields an
 * empty title for localization and does not match a directory-name title search.
 */
function sessionTitle(session: SessionSummary): string {
  return session.blank ? '' : (session.title?.trim() ?? '')
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
): Group {
  return { key, workspaceId, cwd, createdAt, label, sessions: [...members] }
}

/** Apply a stored Ungrouped order and append newly loose Sessions by recency. */
function orderedUngrouped(
  members: readonly SessionSummary[],
  stored: readonly string[] | undefined,
  summaries: SessionListState['byId'],
): SessionSummary[] {
  const byId = new Map(members.map(session => [session.id as string, session]))
  const ids = stored === undefined
    ? orderByRecency(members.map(session => session.id), summaries)
    : reconcileManualOrder(members.map(session => session.id), stored, summaries)
  return ids.flatMap((id) => {
    const session = byId.get(id)
    /* v8 ignore next -- ids are projected exclusively from the members used to build byId. */
    return session === undefined ? [] : [session]
  })
}

/**
 * Group Sessions by Workspace: one group per caller-ordered entity, with
 * members resolved from caller-ordered sessionIds. Sessions outside every
 * Workspace trail in the browser-local Ungrouped order, which falls back to
 * recency before that order is initialized.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
  ungroupedOrder: readonly string[] | undefined,
  requiredGroups: ReadonlySet<string> = new Set(),
): Group[] {
  const current = currentRowSessionId(list)
  const groups: Group[] = []
  const accounted = new Set<SessionId>()
  for (const workspace of workspaces) {
    const members: SessionSummary[] = []
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id]
      if (summary === undefined) continue // account may lead the list pull; the row appears when the summary lands
      accounted.add(id)
      if (!sessionVisible(summary, current, archived, archivedFilter)) continue
      members.push(summary)
    }
    // The archived-only view lists archives, not the Workspace inventory, so
    // a Workspace without archived Sessions contributes no group.
    if (archivedFilter === 'only' && members.length === 0 && !requiredGroups.has(workspace.workspaceId)) continue
    groups.push(buildGroup(
      workspace.workspaceId, workspace.workspaceId, workspace.path,
      Date.parse(workspace.createdAt), workspace.title, members,
    ))
  }
  const stray = list.ids
    .map(id => list.byId[id])
    .filter((s): s is SessionSummary =>
      s !== undefined && !accounted.has(s.id) && sessionVisible(s, current, archived, archivedFilter))
  if (stray.length > 0) {
    groups.push(buildGroup(
      UNGROUPED_KEY,
      undefined,
      undefined,
      undefined,
      '',
      orderedUngrouped(stray, ungroupedOrder, list.byId),
    ))
  }
  return groups
}

/** Keep navigation presentation independent from domain-owned interaction objects. */
function visiblePendingKind(kind: string | undefined): SessionPendingInteractionStatus | undefined {
  switch (kind) {
    case 'approval':
    case 'plan-review':
    case 'question':
      return kind
    default:
      return undefined
  }
}

function runningChildCount(list: SessionListState, parentId: SessionId, statuses: SessionStatuses): number {
  return list.projectionsBySession[parentId]?.values.subagentCatalog?.reduce(
    (count, child) => count + ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true ? 1 : 0),
    0,
  ) ?? 0
}

function sessionNode(
  s: SessionSummary,
  list: SessionListState,
  statuses: SessionStatuses,
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): SessionNode {
  const status = statuses.get(s.id)
  const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
  // Rows show the checkout the Session works in; grouping stays with the header's original project.
  const root = selectSessionDirectory(list, s.id)
  return {
    id: s.id,
    title: sessionTitle(s),
    blank: s.blank,
    running: status?.running ?? s.running,
    runningSubagentCount: runningChildCount(list, s.id, statuses),
    completed: status?.completionUnread === true,
    failed: status?.completionFailed === true,
    pinned: !archived.has(s.id) && pinned.has(s.id),
    archived: archived.has(s.id),
    updatedAt: s.updatedAt,
    ...(root === undefined || root === '' ? {} : { cwd: root }),
    ...(pendingInteraction === undefined ? {} : { pendingInteraction }),
  }
}

/** Add details only to visible children, using the Session that opens on click. */
function childDetails(node: SessionNode, list: SessionListState): SessionNode {
  const id = node.relay?.currentId ?? node.id
  return { ...node, ...selectChildSessionDetails(list, id) }
}

/** Group explicit model-switch links within one visible Workspace section. */
function groupModelSwitches(
  nodes: readonly SessionNode[], list: SessionListState, owners?: ReadonlyMap<SessionId, string>,
): SessionNode[] {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const metadata = (id: SessionId) => list.byId[id]?.projectionValues?.sessionListMetadata
  const from = (id: SessionId): SessionId | undefined => {
    const parent = metadata(id)?.relayFromSessionId
    return parent !== undefined && byId.has(parent) && owners?.get(id) === owners?.get(parent) ? parent : undefined
  }
  const branches = new Map<SessionId, SessionNode[]>()
  const roots: SessionNode[] = []
  for (const node of nodes) {
    const parent = from(node.id)
    if (parent === undefined || parent === node.id) roots.push(node)
    else {
      const siblings = branches.get(parent)
      if (siblings === undefined) branches.set(parent, [node])
      else siblings.push(node)
    }
  }
  if (branches.size === 0) return [...nodes]
  const seen = new Set<SessionId>()
  const order = (node: SessionNode) => metadata(node.id)?.relayAt ?? node.updatedAt
  const grouped = roots.map((root) => {
    const queue = [root]
    const segments: SessionNode[] = []
    let latest: SessionNode | undefined
    let openable: SessionNode | undefined
    for (const node of queue) {
      if (seen.has(node.id)) continue
      seen.add(node.id)
      const selection = list.byId[node.id]?.projectionValues?.modelSelection
      const model = selection?.next ?? selection?.lastUsed ?? undefined
      const label = model === undefined ? undefined : `${model.displayName || model.model.split('/').at(-1)} · ${model.provider.startsWith('acp:') ? 'ACP' : 'API'}`
      segments.push(label === undefined ? node : { ...node, relayModel: label })
      const children = branches.get(node.id) ?? []
      for (const child of children) queue.push(child)
      if (children.length === 0 && (latest === undefined || order(node) >= order(latest))) latest = node
      if (!node.archived && (openable === undefined || order(node) >= order(openable))) openable = node
    }
    if (segments.length < 2) return root
    const currentId = (latest?.archived === false ? latest : openable ?? latest ?? root).id
    const history = segments.slice(1).sort((a, b) => order(a) - order(b))
    const pending = segments.find(segment => segment.pendingInteraction !== undefined)?.pendingInteraction
    return {
      ...root,
      blank: false,
      title: root.title || segments.find(segment => segment.title !== '')?.title || '',
      updatedAt: segments.reduce((time, segment) => Math.max(time, segment.updatedAt), root.updatedAt),
      runningSubagentCount: segments.reduce((sum, segment) => sum + segment.runningSubagentCount, 0),
      pendingCount: segments.filter(segment => segment.pendingInteraction !== undefined).length,
      running: segments.some(segment => segment.running),
      completed: segments.some(segment => segment.completed),
      failed: segments.some(segment => segment.failed),
      archived: segments.every(segment => segment.archived),
      ...(pending === undefined ? {} : { pendingInteraction: pending }),
      relay: { currentId, segments: [segments[0] ?? root, ...history] },
    }
  })
  // Malformed/cyclic links have no root. Preserve their access as individual rows.
  return [...grouped, ...nodes.filter(node => !seen.has(node.id))]
}

/**
 * Attach spawned task Sessions under the row of the conversation that spawned
 * them, one level per lineage link.
 *
 * Tasks and catalog children nest only under a parent that this same
 * derivation rendered: a spawned Session whose source is filtered out, archived
 * away, or listed under another Workspace keeps its own top-level row, so a row
 * can never disappear into a source the reader cannot see. A parent row
 * aggregates its descendants' live attention (running, unread completion, and a
 * pending interaction) because a collapsed subtree would otherwise hide the fact
 * that one of its children needs the user.
 * @param nodes - top-level row candidates in derivation order.
 * @param list - Current catalog and parent links.
 * @param statuses - Live attention by Session.
 * @param archived - Sessions hidden from child navigation.
 * @returns the rows that remain top-level, with their descendants attached.
 */
function nestTaskChildren(
  nodes: readonly SessionNode[],
  list: SessionListState,
  statuses: SessionStatuses,
  archived: ReadonlySet<SessionId>,
): SessionNode[] {
  const summaries = list.byId
  const owner = new Map<SessionId, SessionId>()
  for (const node of nodes) {
    owner.set(node.id, node.id)
    for (const segment of node.relay?.segments ?? []) owner.set(segment.id, node.id)
  }
  const childrenByParent = new Map<SessionId, SessionNode[]>()
  const roots: SessionNode[] = []
  for (const node of nodes) {
    const summary = summaries[node.id]
    const parentId = summary?.origin === 'task' && summary.parentId !== undefined ? owner.get(summary.parentId) : undefined
    if (parentId === undefined || parentId === node.id) {
      roots.push(node)
      continue
    }
    const siblings = childrenByParent.get(parentId)
    const child = childDetails(node, list)
    if (siblings === undefined) childrenByParent.set(parentId, [child])
    else siblings.push(child)
  }
  const unpinned = new Set<SessionId>()
  for (const [parentId, rootId] of owner) {
    const catalog = list.projectionsBySession[parentId]?.values.subagentCatalog
    if (catalog === undefined) continue
    const children = childrenByParent.get(rootId) ?? []
    const seen = new Set(children.map(child => child.id))
    for (const entry of catalog) {
      const child = summaries[entry.id]
      if (entry.mode === 'external' || child?.origin !== 'subagent' || child.parentId !== parentId
        || archived.has(entry.id) || seen.has(entry.id)) continue
      seen.add(entry.id)
      const row = sessionNode(child, list, statuses, unpinned, archived)
      children.push(childDetails({ ...row, title: entry.label?.trim() || row.title || entry.id, blank: false }, list))
    }
    if (children.length > 0) childrenByParent.set(rootId, children)
  }
  if (childrenByParent.size === 0) return roots
  /** Attach one row's descendants bottom-up, aggregating their live attention. */
  const attach = (node: SessionNode, seen: ReadonlySet<SessionId>): SessionNode => {
    const children = childrenByParent.get(node.id)
    if (children === undefined || seen.has(node.id)) return node
    const nextSeen = new Set(seen).add(node.id)
    const nested = children.map(child => attach(child, nextSeen))
    const pending = node.pendingInteraction ?? nested.find(child => child.pendingInteraction !== undefined)?.pendingInteraction
    return {
      ...node,
      children: nested,
      pendingCount: nested.reduce((total, child) => total + (child.pendingCount ?? Number(child.pendingInteraction !== undefined)),
        node.pendingCount ?? Number(node.pendingInteraction !== undefined)),
      running: node.running || nested.some(child => summaries[child.id]?.origin === 'task' && child.running),
      completed: node.completed || nested.some(child => child.completed),
      failed: node.failed || nested.some(child => child.failed),
      ...(pending === undefined ? {} : { pendingInteraction: pending }),
    }
  }
  return roots.map(node => attach(node, new Set()))
}

/**
 * Derive the workspace browser groups. Every visible Session starts as a
 * top-level row; spawned task Sessions then nest under the row of their source
 * (see {@link nestTaskChildren}).
 *
 * Every group shows, except that the archived-only filter drops groups
 * without visible members; sessions populate under expanded groups with
 * pinned rows leading in the selected local order. Blank sessions are
 * excluded except for the selected provisional New Session row; archived
 * sessions keep their slots and appear per the archived filter. Content
 * search lives outside this derivation (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot (`mainView` retention feeds containsCurrent).
 * @param workspaces - real Workspaces in Host group order with caller-projected Session order.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param view - local expansion arrays.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  view: TreeView,
): GroupNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const expandedGroups = new Set(view.expandedGroups)
  const current = currentRowSessionId(list)
  const currentGroup = current === undefined
    ? undefined
    : owningGroupKey(workspaces, current)
  const groups: GroupNode[] = []
  const hidden = hiddenWorkspaceKeys(workspaces, view)
  const currentWorkspace = workspaces.find(workspace => workspace.workspaceId === currentGroup)
  const requiredGroups = new Set<string>()
  if (currentWorkspace !== undefined && hidden.has(currentWorkspace.workspaceId)) {
    for (const workspace of workspaces) {
      if (workspace.workspaceId === currentWorkspace.workspaceId
        || folderContains(workspace.path, currentWorkspace.path)) requiredGroups.add(workspace.workspaceId)
    }
  }
  for (const g of groupByWorkspace(list, workspaces, archived, rowState.archivedFilter, view.ungroupedOrder, requiredGroups)) {
    if (g.workspaceId !== undefined && hidden.has(g.key) && !requiredGroups.has(g.key)) continue
    const members = hidden.has(g.key)
      ? g.sessions.filter(session => g.key === currentGroup && session.id === current)
      : g.sessions
    const expanded = expandedGroups.has(g.key) || requiredGroups.has(g.key)
    groups.push({
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      sessionCount: members.length,
      expanded,
      containsCurrent: g.key === currentGroup,
      sessions: expanded
        ? nestTaskChildren(
          groupModelSwitches(sectionMembers(members, pinned, archived)
            .map(session => sessionNode(session, list, statuses, pinned, archived)), list),
          list, statuses, archived,
        )
        : [],
    })
  }
  return groups
}

/**
 * Select complete flat-list membership, independently of archive visibility.
 * @param list - sessions list snapshot.
 * @returns known ordinary Session ids, including archives and only the current blank.
 */
export function sessionMemberIds(list: SessionListState): SessionId[] {
  return visibleSessionIds(list, [], 'show')
}

/**
 * Select visible flat-list members without deriving row presentation or ordering.
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - registry-global archive set.
 * @param archivedFilter - archived-row visibility choice.
 * @returns known visible Session ids in list order, including ordinary forks and only the current blank.
 */
export function visibleSessionIds(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
): SessionId[] {
  const archived = new Set(archivedSessionIds)
  const current = currentRowSessionId(list)
  return list.ids.filter((id) => {
    const s = list.byId[id]
    return s !== undefined && sessionVisible(s, current, archived, archivedFilter)
  })
}

/**
 * Derive flat rows from the browser's complete ordered Session ids, with
 * pinned rows fronted ahead of the supplied order.
 * @param list - sessions list snapshot used to select the ids.
 * @param sessionIds - complete account members in the selected order, including hidden archives.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @returns flat rows in sectioned order with current status indicators.
 */
export function deriveFlat(
  list: SessionListState,
  sessionIds: readonly SessionId[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  workspaces: readonly WorkspaceView[] = [],
  view: Pick<TreeView, 'hiddenWorkspaceIds' | 'showHiddenWorkspaces'> = {},
): SessionNode[] {
  const archived = new Set(rowState.archivedSessionIds)
  const pinned = new Set(rowState.pinnedSessionIds)
  const current = currentRowSessionId(list)
  const hidden = hiddenWorkspaceKeys(workspaces, view)
  const owners = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) {
      if (!owners.has(id)) owners.set(id, workspace.workspaceId)
    }
  }
  const members = sessionIds.flatMap((id) => {
    const session = list.byId[id]
    if (session === undefined) return []
    const tucked = hidden.has(owners.get(id) ?? UNGROUPED_KEY)
    if (tucked && id !== current) return []
    return sessionVisible(session, current, archived, rowState.archivedFilter) ? [session] : []
  })
  return groupModelSwitches(sectionMembers(members, pinned, archived)
    .map(session => sessionNode(session, list, statuses, pinned, archived)), list, owners)
}

/** Display label of each Session's Workspace: its first Workspace's title, else its cwd label. */
function workspaceLabels(workspaces: readonly WorkspaceView[]): (summary: SessionSummary) => string {
  const workspaceBySession = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title)
    }
  }
  return summary => workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd)
}

/**
 * Search index over the Sessions sidebar search can show, newest first: title
 * and Workspace match fuzzily, the Session id as a substring. Blank placeholders
 * are left out because their canonical title displays localized.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param previous - the index of an earlier list; its prepared titles, labels, and ids are reused.
 * @returns the index {@link deriveSearchResults} searches.
 */
export function sessionSearchIndex(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  previous?: TextSearchIndex<SessionSummary>,
): TextSearchIndex<SessionSummary> {
  const archived = new Set(archivedSessionIds)
  const current = currentRowSessionId(list)
  const labelOf = workspaceLabels(workspaces)
  const visible = list.ids.filter((id) => {
    const summary = list.byId[id]
    return summary !== undefined && !summary.blank && sessionVisible(summary, current, archived, archivedFilter)
  })
  const sessions = orderByRecency(visible, list.byId).map(id => list.byId[id] as SessionSummary)
  const keys = (summary: SessionSummary): SearchKeys => ({ fuzzy: [sessionTitle(summary), labelOf(summary)], substring: [summary.id] })
  return previous === undefined ? new TextSearchIndex(sessions, keys) : previous.update(sessions, keys)
}

/**
 * Merge immediate title/Workspace/Session id fuzzy matches with ranked Host content
 * matches. Local rows lead best match first, newest first among equal matches;
 * content-only rows retain backend order, and duplicate sessions receive the
 * backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param statuses - unified UI status by Session.
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @param index - {@link sessionSearchIndex} of the same list, Workspaces, and archive choice.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  statuses: SessionStatuses,
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
  index: TextSearchIndex<SessionSummary>,
): SearchResultSet {
  if (query.trim() === '') return { items: [], hasMore: false }
  const archived = new Set(archivedSessionIds)
  const current = currentRowSessionId(list)
  const labelOf = workspaceLabels(workspaces)
  const contentBySession = new Map<SessionId, SessionSearchResultItem>()
  for (const item of content.items) {
    if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item)
  }

  const orderedLocal = index.search(query)

  const ordered: SessionSummary[] = []
  const included = new Set<SessionId>()
  const include = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return
    included.add(summary.id)
    ordered.push(summary)
  }
  for (const summary of orderedLocal) include(summary)
  for (const item of content.items) {
    const summary = list.byId[item.sessionId]
    if (summary !== undefined && !summary.blank && sessionVisible(summary, current, archived, archivedFilter)) include(summary)
  }

  return {
    items: ordered.slice(0, limit).map((summary) => {
      const match = contentBySession.get(summary.id)
      const status = statuses.get(summary.id)
      const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind)
      return {
        id: summary.id,
        title: sessionTitle(summary),
        workspace: labelOf(summary),
        running: status?.running ?? summary.running,
        runningSubagentCount: runningChildCount(list, summary.id, statuses),
        ...(pendingInteraction === undefined
          ? {}
          : { pendingInteraction }),
        completed: status?.completionUnread === true,
        failed: status?.completionFailed === true,
        archived: archived.has(summary.id),
        ...match === undefined ? {} : { snippet: match.snippet },
      }
    }),
    hasMore: content.hasMore || ordered.length > limit,
  }
}

/** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
function folderPath(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/** Compare directory boundaries, preserving the root directory as an ancestor. */
function folderContains(parent: string, child: string): boolean {
  if (parent === '' || child === '') return false
  const root = folderPath(parent)
  const path = folderPath(child)
  return root !== path && path.startsWith(`${root}/`)
}

/** Resolve persisted Workspace ids to all registered paths below those roots. */
function hiddenWorkspaceKeys(
  workspaces: readonly WorkspaceView[],
  view: Pick<TreeView, 'hiddenWorkspaceIds' | 'showHiddenWorkspaces'>,
): Set<string> {
  if (view.showHiddenWorkspaces === true) return new Set()
  const stored = new Set(view.hiddenWorkspaceIds ?? [])
  const roots = workspaces.filter(workspace => stored.has(workspace.workspaceId))
  return new Set(workspaces.filter(workspace => roots.some(root =>
    root.workspaceId === workspace.workspaceId
      || (root.path !== '' && workspace.path !== '' && folderPath(root.path) === folderPath(workspace.path))
      || folderContains(root.path, workspace.path),
  )).map(workspace => workspace.workspaceId))
}

/**
 * Find the nearest registered ancestor, excluding the Workspace directory itself.
 * Paths use Host spelling; matching is case-sensitive, like Workspace identity.
 * @param path - Workspace directory.
 * @param parents - registered Workspace directory paths.
 * @returns the owning parent path, or undefined when no parent contains the Workspace.
 */
export function owningParentFolder(path: string, parents: readonly string[]): string | undefined {
  const child = folderPath(path)
  let owner: string | undefined
  let length = -1
  for (const parent of parents) {
    const root = folderPath(parent)
    if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
      owner = parent
      length = root.length
    }
  }
  return owner
}

/**
 * Deepest node common to every ancestry chain. Each chain runs from the node
 * itself to its component root, so the first shared node is the deepest one.
 * @param chains - non-empty ancestry chains of one containment component.
 * @returns the deepest common Workspace identity.
 */
function deepestCommonAncestor(chains: readonly (readonly string[])[]): string {
  /* v8 ignore next -- a component is always built from at least one session-bearing Workspace. */
  const head = chains[0] ?? []
  for (const node of head) {
    if (chains.every(chain => chain.includes(node))) return node
  }
  /* v8 ignore next -- a component shares its own root, so the head chain always yields the anchor. */
  throw new Error('containment component without a common ancestor')
}

/**
 * Flatten grouped views to the session-bearing root of every containment
 * component.
 *
 * A component's **anchor** is the deepest registered Workspace that contains —
 * as ancestor or self — every Workspace of the component holding at least one
 * Session. That anchor is the directory work actually happens in; the path
 * ancestors above it are registration noise, so grouped views stop rendering
 * them. When the anchor has registered children it is dropped too: those
 * children take over the top level and the anchor's own Sessions lose their
 * account, which is what rolls them into the browser's Ungrouped bucket. An
 * anchor without children is kept, because hiding it would empty the tree
 * instead of flattening it; only its ancestors go away.
 *
 * Components are independent, so unrelated roots (directories with no common
 * ancestor) flatten side by side rather than being forced under one another,
 * and a tree without any session-bearing Workspace is left untouched.
 * @param workspaces - registered Workspaces in Host order.
 * @returns the Workspaces grouped views still account for, in the supplied order.
 */
export function flattenWorkspaceRoots(workspaces: readonly WorkspaceView[]): WorkspaceView[] {
  const idByPath = new Map(workspaces.map(workspace => [workspace.path, workspace.workspaceId]))
  const paths = workspaces.map(workspace => workspace.path)
  const parentOf = new Map<string, string | undefined>()
  const withChildren = new Set<string>()
  for (const workspace of workspaces) {
    const parentPath = owningParentFolder(workspace.path, paths)
    const parentId = parentPath === undefined ? undefined : idByPath.get(parentPath)
    parentOf.set(workspace.workspaceId, parentId)
    if (parentId !== undefined) withChildren.add(parentId)
  }
  /** Self-to-root ancestry; containment cannot cycle, so the walk always ends. */
  const ancestry = (id: string): string[] => {
    const chain = [id]
    for (let parent = parentOf.get(id); parent !== undefined; parent = parentOf.get(parent)) chain.push(parent)
    return chain
  }
  const components = new Map<string, string[]>()
  for (const workspace of workspaces) {
    if (workspace.sessionIds.length === 0) continue
    const chain = ancestry(workspace.workspaceId)
    // A chain starts at the Workspace itself, so its last node is this component's root.
    const root = chain[chain.length - 1] as string
    const members = components.get(root)
    if (members === undefined) components.set(root, [workspace.workspaceId])
    else members.push(workspace.workspaceId)
  }
  const hidden = new Set<string>()
  for (const members of components.values()) {
    const anchor = deepestCommonAncestor(members.map(id => ancestry(id)))
    const chain = ancestry(anchor)
    for (const node of withChildren.has(anchor) ? chain : chain.slice(1)) hidden.add(node)
  }
  return workspaces.filter(workspace => !hidden.has(workspace.workspaceId))
}
