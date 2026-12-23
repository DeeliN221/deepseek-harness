/**
 * Resolve one linear model-switch chain over the Client Session list snapshot.
 * Pure browser-safe reads: no plugin runtime dependency, so client plugins
 * inline this module instead of requesting a module-table row this package
 * does not publish.
 * @module @deepseek-ai/dsh-api-session-controller/client/relay-chain
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from './service.ts'

/** One Session in a resolved model-switch chain. */
export interface RelayChainMember {
  /** Session identity. */
  readonly id: SessionId
  /** List row the member was resolved from. */
  readonly summary: SessionSummary
  /** Whether the registry-global archive set holds this member. */
  readonly archived: boolean
  /** Whether the Session list marks this member as an unsent blank Session. */
  readonly blank: boolean
  /** Relay predecessor recorded by the list projection, when it links inside this snapshot. */
  readonly relayFromSessionId?: SessionId
  /** Time of the event that recorded the model relay, when present. */
  readonly relayAt?: number
}

/** Visibility and scope facts a caller uses to partition chains. */
export interface RelayChainOptions {
  /** Registry-global archived Session ids. */
  readonly archived?: ReadonlySet<SessionId>
  /** Whether one listed Session is accessible to this caller; defaults to included. */
  readonly visible?: (id: SessionId) => boolean
  /**
   * Workspace or permission scope of one Session. Passing this function makes
   * every linked member require the same defined scope; differing or absent
   * scopes fall back to a single segment.
   */
  readonly scopeOf?: (id: SessionId) => string | undefined
}

/** Resolved chain state for one requested Session. */
export interface RelayChain {
  /** Session whose chain was requested. */
  readonly requestedId: SessionId
  /** Root member of the resolved chain. */
  readonly root: SessionId
  /** Effective head: the last non-archived member, or the last member when all are archived. */
  readonly head: SessionId
  /** Every resolved member in root-to-head order, including blank and archived members. */
  readonly members: readonly RelayChainMember[]
  /**
   * Members the conversation timeline displays in root-to-head order: blank
   * members and archived blank members are omitted, archived non-blank members
   * stay as read-only history, and members after the head are omitted.
   */
  readonly segments: readonly RelayChainMember[]
  /** Whether every member is archived, so the whole chain is read-only. */
  readonly readOnly: boolean
}

interface Link {
  readonly parent: SessionId
  readonly at?: number
}

const HIDDEN_ORIGINS = new Set(['side', 'subagent'])

function metadataOf(summary: SessionSummary) {
  return summary.projectionValues?.sessionListMetadata
}

/** Model label one switch-chain segment displays, combining model and engine kind. */
export function relayModelLabel(summary: SessionSummary): string | undefined {
  const selection = summary.projectionValues?.modelSelection
  const model = selection?.next ?? selection?.lastUsed ?? undefined
  if (model === undefined) return undefined
  return `${model.displayName || model.model.split('/').at(-1)} · ${model.provider.startsWith('acp:') ? 'ACP' : 'API'}`
}

function memberOf(
  summary: SessionSummary,
  archived: ReadonlySet<SessionId>,
): RelayChainMember {
  const metadata = metadataOf(summary)
  const parent = metadata?.relayFromSessionId
  return {
    id: summary.id,
    summary,
    archived: archived.has(summary.id),
    blank: summary.blank,
    ...parent === undefined ? {} : { relayFromSessionId: parent },
    ...metadata?.relayAt === undefined ? {} : { relayAt: metadata.relayAt },
  }
}

function singleton(list: SessionListState, id: SessionId, options: RelayChainOptions): RelayChain {
  const summary = list.byId[id]
  if (summary === undefined) {
    const archived = options.archived ?? new Set<SessionId>()
    return { requestedId: id, root: id, head: id, members: [], segments: [], readOnly: archived.has(id) }
  }
  const archived = options.archived ?? new Set<SessionId>()
  const member = memberOf(summary, archived)
  return {
    requestedId: id,
    root: id,
    head: id,
    members: [member],
    segments: member.blank ? [] : [member],
    readOnly: member.archived,
  }
}

/** Whether a list row can belong to a model-switch chain at all. */
function eligible(summary: SessionSummary | undefined): summary is SessionSummary {
  return summary !== undefined
    && !(summary.origin !== undefined && HIDDEN_ORIGINS.has(summary.origin))
}

/**
 * Resolve the linear model-switch chain containing one Session.
 *
 * Only `relayFromSessionId` links join Sessions. A link leaves the chain when
 * the predecessor is absent, hidden, outside the requested visibility or
 * scope, or when the connected component branches or cycles; the requested
 * Session then resolves as its own single segment. Blank members and archived
 * blank members stay out of the displayed timeline, while archived members
 * with history remain as read-only history. The head is the last non-archived
 * member, or the last member when the whole chain is archived.
 * @param list - sessions list snapshot whose metadata records relay links.
 * @param sessionId - Session whose chain is required.
 * @param options - archive, visibility, and scope facts.
 * @returns the resolved chain.
 */
export function resolveRelayChain(
  list: SessionListState,
  sessionId: SessionId,
  options: RelayChainOptions = {},
): RelayChain {
  const archived = options.archived ?? new Set<SessionId>()
  const requested = list.byId[sessionId]
  if (!eligible(requested)) return singleton(list, sessionId, options)
  const visible = (id: SessionId): boolean => {
    const summary = list.byId[id]
    if (!eligible(summary)) return false
    return options.visible?.(id) !== false
  }
  const scopeOf = options.scopeOf
  const validScope = (id: SessionId): boolean => {
    if (scopeOf === undefined) return true
    const scope = scopeOf(id)
    return scope !== undefined
  }
  const linked = (summary: SessionSummary): Link | undefined => {
    const parent = metadataOf(summary)?.relayFromSessionId
    if (parent === undefined || parent === summary.id) return undefined
    const at = metadataOf(summary)?.relayAt
    return at === undefined ? { parent } : { parent, at }
  }
  const scopeMatches = (child: SessionId, parent: SessionId): boolean => {
    if (scopeOf === undefined) return true
    const childScope = scopeOf(child)
    return childScope !== undefined && childScope === scopeOf(parent)
  }
  const validLink = (id: SessionId): SessionId | undefined => {
    const summary = list.byId[id]
    if (!eligible(summary) || !visible(id) || !validScope(id)) return undefined
    const link = linked(summary)
    if (link === undefined) return undefined
    const parent = link.parent
    if (!visible(parent) || !validScope(parent) || !scopeMatches(id, parent)) return undefined
    return parent
  }

  // The requested Session's own predecessor must be reachable, or the chain
  // falls back to this single segment.
  if (linked(requested) !== undefined && validLink(sessionId) === undefined) {
    return singleton(list, sessionId, options)
  }
  const children = new Map<SessionId, SessionId[]>()
  for (const summary of Object.values(list.byId)) {
    if (!eligible(summary)) continue
    const parent = validLink(summary.id)
    if (parent === undefined) continue
    const siblings = children.get(parent)
    if (siblings === undefined) children.set(parent, [summary.id])
    else siblings.push(summary.id)
  }
  // Walk to the chain root; a missing or cyclic predecessor falls back to the
  // requested Session alone.
  let root = sessionId
  const up = new Set<SessionId>([root])
  for (;;) {
    const summary = list.byId[root] as SessionSummary
    if (linked(summary) === undefined) break
    const parent = validLink(root)
    if (parent === undefined || up.has(parent)) return singleton(list, sessionId, options)
    root = parent
    up.add(root)
  }
  if (!validScope(root)) return singleton(list, sessionId, options)
  // A linear chain has one child at every member; a branch keeps every branch
  // member as an independent single segment.
  const ids: SessionId[] = [root]
  const seen = new Set<SessionId>(ids)
  for (let cursor = 0; cursor < ids.length; cursor += 1) {
    const id = ids[cursor] as SessionId
    const next = children.get(id) ?? []
    if (next.length > 1) return singleton(list, sessionId, options)
    const child = next[0]
    if (child === undefined) continue
    if (seen.has(child)) return singleton(list, sessionId, options)
    seen.add(child)
    ids.push(child)
  }
  if (!seen.has(sessionId)) return singleton(list, sessionId, options)
  const members = ids.map(id => memberOf(list.byId[id] as SessionSummary, archived))
  let headIndex = -1
  for (let index = members.length - 1; index >= 0; index -= 1) {
    if (!(members[index] as RelayChainMember).archived) {
      headIndex = index
      break
    }
  }
  const readOnly = headIndex === -1
  const headMember = members[readOnly ? members.length - 1 : headIndex] as RelayChainMember
  const lastDisplayIndex = readOnly ? members.length - 1 : headIndex
  const segments = members.filter((member, index) => index <= lastDisplayIndex && !member.blank)
  return {
    requestedId: sessionId,
    root,
    head: headMember.id,
    members,
    segments,
    readOnly,
  }
}

/**
 * Resolve the ordered Session ids one model-switch chain contains.
 * @param list - sessions list snapshot whose metadata records relay links.
 * @param sessionId - Session whose chain is required.
 * @param options - archive, visibility, and scope facts.
 * @returns chain member ids from root to head; an unlinked Session is alone.
 */
export function relayChainIds(
  list: SessionListState,
  sessionId: SessionId,
  options: RelayChainOptions = {},
): SessionId[] {
  return resolveRelayChain(list, sessionId, options).members.map(member => member.id)
}
/** Structural Workspace membership accepted by the chain resolver. */
export interface RelayChainWorkspace {
  readonly workspaceId: string
  readonly sessionIds: readonly SessionId[]
}

/**
 * Resolve one chain inside the Workspace browser's ownership partition.
 * @param list - sessions list snapshot.
 * @param workspaces - registered Workspaces with session membership.
 * @param archivedSessionIds - registry-global archive set.
 * @param sessionId - any member of the conversation.
 * @returns the resolved chain; cross-workspace links fall back to one segment.
 */
export function resolveWorkspaceRelayChain(
  list: SessionListState,
  workspaces: readonly RelayChainWorkspace[],
  archivedSessionIds: readonly SessionId[],
  sessionId: SessionId,
): RelayChain {
  const owners = new Map<SessionId, string>()
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) {
      if (!owners.has(id)) owners.set(id, workspace.workspaceId)
    }
  }
  return resolveRelayChain(list, sessionId, {
    archived: new Set(archivedSessionIds),
    scopeOf: id => owners.get(id) ?? UNGROUPED_GROUP,
  })
}

/** Group key shared with Sessions outside every registered Workspace. */
const UNGROUPED_GROUP = ''
