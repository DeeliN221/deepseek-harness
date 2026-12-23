// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  GroupKey, NodeKey, RenderEntry,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import {
  Button, FenceCodeBlock, IconChevronDownOutlineRegular, MarkdownDelegateProvider, Modal,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isAtOrOutside } from '../contract/group-tree.ts'
import type { ChatFlowHookContext, ChatScrollPosition, ChatViewSlotProps, OpenFileOptions } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatSnapshot } from '../contract/snapshot.ts'
import { turnProcessOpen } from '../stores.ts'
import { turnProcessAlwaysOpen, turnProcessLockedOpen } from '../contract/turn-process.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { TurnNavigator } from './TurnNavigator.tsx'
import { ChainHistoryChatView } from './ChainHistoryChatView.tsx'
import { ChatAside } from './ChatAside.tsx'
import { mergeTurnRailItems, turnFileGroups } from './turn-rail-items.ts'
import { useTextInteraction } from './text-interaction.ts'
import { useChatScroll } from './use-chat-scroll.ts'
import {
  CHAT_RENDER_WINDOW_NODES, anchoredRenderWindow, earlierRenderWindow, historyRenderWindow,
  historyWindowTriggered, laterRenderWindow, renderWindowAnchor, resolveRenderWindow, savedAnchorIndex,
} from './render-window.ts'
import type { ChatRenderWindowAnchor } from './render-window.ts'
import { fileAddressFor, fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import css from './ChatView.module.css'

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/**
 * Durable input identities suppress matching echoes in the same render.
 * The last input's Turn also distinguishes an empty opening control from
 * one whose human input or trigger notice is already present.
 */
function observedInputs(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
): { readonly rpcIds: ReadonlySet<string>; readonly lastInputTurn: number | undefined } {
  const observed = new Set<string>()
  let lastInputTurn: number | undefined
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || !isAtOrOutside(node, 'input')) continue
    if (node.location.kind === 'turn' || node.location.kind === 'step') lastInputTurn = node.location.turn.turn
    const data: unknown = node.data
    const source = typeof data === 'object' && data !== null && 'source' in data ? data.source : undefined
    if (typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'user'
      && 'rpcId' in source && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  return { rpcIds: observed, lastInputTurn }
}

type PendingInput = PendingSubmission | InboxState['next-step'][number]

/** How long fold transitions stay enabled after a Turn stops running. */
const MOTION_TAIL_MS = 800

/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView(props: ChatViewSlotProps) {
  return props.chainSegment?.role === 'history'
    ? <ChainHistoryChatView {...props} />
    : <PrimaryChatView {...props} />
}

/**
 * The Chat view slot entry for the current/head Session: pure component over
 * the composed props; each ordered business Node crosses the keyed renderer
 * seat. A historical chain segment renders through {@link ChainHistoryChatView}.
 * @param props - composed Chat view props.
 * @returns the rendered Chat view.
 */
function PrimaryChatView({
  useSession, useChat, useConversation, useSessions, renderSlot, useStore,
  sessionId, onRevealRequest, openFile, openExternalLink, resolveFilePath, useContextMenu, useResource,
  loadOlder, historyPageId: readHistoryPageId, historyPageState: readHistoryPageState,
  historyPageConsumed, consumeOlder, loadThrough, loadImage, inspectCall, inspectRequest, chatScroll, forkAt,
  usePresentation, useProjection, useFilePathBase, useInteractionIds, dispatchInteraction, t, fileDrag,
  chainSegment,
}: ChatViewSlotProps) {
  const { getTriggerProps } = useContextMenu()
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path),
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const groupedView = useConversation(snapshot => snapshot.views.grouped('chat'))
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const historyWindow = useConversation(snapshot => snapshot.historyWindow)
  const historyRevision = useConversation(snapshot => snapshot.historyWindow?.revision ?? 0)
  const committedHistoryPages = useConversation(snapshot => snapshot.historyPageIds)
  const historyPageResult = useSession(snapshot => snapshot.historyPageResult)
  const historyPageResults = useSession(snapshot => snapshot.historyPageResults)
  const currentHistoryPage = useSession(snapshot => snapshot.historyPageId)
  const pendingHistoryAnchor = useRef<{
    readonly sessionId: string
    readonly key: string
    /** The reader can move while a page loads. Keep both original edges independent of that position. */
    readonly retained?: ChatRenderWindowAnchor
    readonly pageId?: number
    readonly localRevision?: number
  } | null>(null)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const nodeStore = useChat(s => s.nodes)
  const [renderWindow, setRenderWindow] = useState<ChatRenderWindowAnchor | null>(null)
  const savedPosition = chatScroll.read()
  const localReader = useRef<{ sessionId: string; position: ChatScrollPosition | null }>({ sessionId, position: savedPosition })
  const sharedPage = readHistoryPageState?.()
  const observedSharedPage = useRef({ sessionId, pageId: sharedPage?.result === 'pending' ? undefined : sharedPage?.id })
  const [, retrySharedPage] = useState(0)
  const localChatScroll = useMemo(() => ({
    read: () => chatScroll.read(),
    save: (position: ChatScrollPosition | null) => {
      localReader.current = { sessionId, position }
      chatScroll.save(position)
      const page = readHistoryPageState?.()
      if (position !== null && pendingHistoryAnchor.current === null && page?.result === 'pending') {
        observedSharedPage.current = { sessionId, pageId: undefined }
        retrySharedPage(value => value + 1)
      }
    },
  }), [chatScroll, readHistoryPageState, sessionId])
  const readerAtRender = localReader.current
  const observedAtRender = observedSharedPage.current
  const pendingAtRender = pendingHistoryAnchor.current
  const readerForRender = readerAtRender.sessionId === sessionId
    ? readerAtRender : { sessionId, position: savedPosition }
  let observedForRender = observedAtRender.sessionId === sessionId
    ? observedAtRender : { sessionId, pageId: sharedPage?.result === 'pending' ? undefined : sharedPage?.id }
  let pendingPage = pendingAtRender?.sessionId === sessionId ? pendingAtRender : null
  if (sharedPage !== undefined && sharedPage.id !== observedForRender.pageId) {
    const position = readerForRender.position
    const priorResult = pendingPage?.pageId === undefined ? undefined : historyPageResults?.get(pendingPage.pageId)
    if (pendingPage?.pageId === sharedPage.id || sharedPage.result === 'invalidated' || sharedPage.result === 'error') {
      observedForRender = { sessionId, pageId: sharedPage.id }
    } else if ((pendingPage === null || priorResult === 'invalidated' || priorResult === 'error') && position !== null) {
      const key = position.windowAnchorKey ?? (position.anchorKey.startsWith('group:')
        ? renderWindow?.firstKey : position.anchorKey)
      if (key !== undefined) {
        pendingPage = { sessionId, key, pageId: sharedPage.id }
        observedForRender = { sessionId, pageId: sharedPage.id }
      }
    }
  }
  const savedAnchor = useRef<{ readonly sessionId: string; readonly key: string | null } | null>(null)
  const savedForRender = savedAnchor.current?.sessionId === sessionId ? savedAnchor.current
    : { sessionId, key: savedPosition?.windowAnchorKey ?? savedPosition?.anchorKey ?? null }
  useLayoutEffect(() => {
    // A reader event may have landed while React was preparing this render.
    if (readerAtRender.sessionId === sessionId && (localReader.current !== readerAtRender
      || observedSharedPage.current !== observedAtRender || pendingHistoryAnchor.current !== pendingAtRender)) {
      retrySharedPage(value => value + 1)
      return
    }
    localReader.current = readerForRender
    observedSharedPage.current = observedForRender
    pendingHistoryAnchor.current = pendingPage
    savedAnchor.current = savedForRender
  })
  const savedAnchorKey = savedForRender.key
  const savedWindow = useMemo(() => {
    if (order.length <= CHAT_RENDER_WINDOW_NODES || savedAnchorKey === null) return null
    const index = savedAnchorIndex(order, savedAnchorKey)
    if (index < 0) return null
    const bounds = anchoredRenderWindow(order.length, index, CHAT_RENDER_WINDOW_NODES,
      Math.floor(CHAT_RENDER_WINDOW_NODES / 3))
    return renderWindowAnchor(order, sessionId, bounds)
  }, [order, savedAnchorKey, sessionId])
  const pendingPageResult = pendingPage?.pageId === undefined ? undefined
    : historyPageResults?.get(pendingPage.pageId)
      ?? (pendingPage.pageId === currentHistoryPage ? historyPageResult : undefined)
  // The next shared request can replace the pending page in this render before
  // the viewport has observed the old page's terminal result.
  const replacedPageResult = pendingAtRender?.sessionId === sessionId && pendingAtRender.pageId !== undefined
    && pendingAtRender.pageId !== pendingPage?.pageId ? historyPageResults?.get(pendingAtRender.pageId) : undefined
  const historyPageCommitted = pendingPage !== null && pendingPage.sessionId === sessionId
    && pendingPage.pageId !== undefined && committedHistoryPages?.includes(pendingPage.pageId) === true
  const historyPageApplying = pendingPage !== null && pendingPage.sessionId === sessionId
    && pendingPage.pageId !== undefined && historyPageConsumed?.(pendingPage.pageId) === true
  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const previousHistory = useRef({ sessionId, firstSeq, orderLength: order.length })
  const historyChanged = pendingPage !== null && previousHistory.current.sessionId === sessionId
    && (pendingPage.localRevision !== undefined ? pendingPage.localRevision !== historyRevision
      : historyWindowTriggered(previousHistory.current, { firstSeq, orderLength: order.length }))
  // Mount the requested rows before the viewport measures the retained head. Other readers keep their slice.
  let committedWindow: ChatRenderWindowAnchor | null = null
  if (order.length > CHAT_RENDER_WINDOW_NODES && pendingPage !== null
    && (historyChanged || historyPageCommitted || historyPageApplying)) {
    const retained = pendingPage.retained
    const head = savedAnchorIndex(order, retained?.firstKey ?? pendingPage.key)
    if (head >= 0 && retained !== undefined) {
      const end = retained.history === 'tail' ? order.length : order.indexOf(retained.lastKey) + 1
      committedWindow = renderWindowAnchor(order, sessionId, historyRenderWindow(order.length, { start: head, end }), true)
    } else if (head >= 0 && renderWindow?.history === undefined) {
      committedWindow = renderWindowAnchor(order, sessionId, anchoredRenderWindow(order.length, head, CHAT_RENDER_WINDOW_NODES, 0))
    }
  }
  const activeRenderWindow = committedWindow
    ?? (renderWindow?.sessionId === sessionId ? renderWindow : savedWindow ?? renderWindow)
  const renderBounds = useMemo(
    () => resolveRenderWindow(order, sessionId, activeRenderWindow), [activeRenderWindow, order, sessionId],
  )
  // A folded Conversation withholds inherited history: the Chat requests no older pages and shows no history control.
  const inheritedFolded = useConversation(snapshot => snapshot.inheritedHistoryFolded === true)
  // A chain head pages the whole chain through the chain-level history control.
  const chainMode = chainSegment !== undefined
  const hasMore = useSession(s => s.hasMore) && !inheritedFolded && !chainMode
  const localHistory = historyWindow?.pending === true || renderBounds.start > 0
  const foldCompleted = usePresentation(policy => policy.foldCompletedTurns)
  const deferCompletedTurns = usePresentation(policy => policy.collapseTiming === 'next-input')
  const transcriptView = usePresentation(policy => policy.mode)
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  const latestTurn = turnNavigationItems.at(-1)?.turn ?? null
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values). A folded
  // Conversation keeps the whole-log outline out: it points into the withheld history.
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, inheritedFolded ? undefined : turnOutline),
    [turnNavigationItems, turnOutline, inheritedFolded],
  )
  const inbox = useProjection('inbox') as InboxState | undefined
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  // The directory the Session works in now: a relative image target resolves from it, as a relative link does.
  const directory = useSessions(s => selectSessionDirectory(s, sessionId))
  const filePathBase = useFilePathBase(value => value)
  // The raw projection is only an invalidation token; the injected resolver
  // owns its interpretation and reads the same live path base as the opener.
  const fileResources = useMemo(() => ({
    useResource,
    address: (path: string) => fileAddressFor(sessionId, directory, resolveFilePath(path)),
  }), [useResource, sessionId, directory, resolveFilePath, filePathBase])
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path)),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, t, fileDrag, sessionId])
  const codeLabels = useMemo(() => markdownLabels(t).code, [t])
  // Every fence in the flow dispatches by language; the content is the plain
  // code block, so a language without a layer renders as code without diff rows.
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const running = useSession(s => s.running)
  // Fold transitions run while a Turn is live, while an input is pending, and briefly after settling.
  const [motionTail, setMotionTail] = useState(false)
  useEffect(() => {
    if (!deferCompletedTurns) {
      setMotionTail(false)
      return
    }
    if (running) {
      setMotionTail(true)
      return
    }
    const timer = setTimeout(() => { setMotionTail(false) }, MOTION_TAIL_MS)
    return () => { clearTimeout(timer) }
  }, [running, deferCompletedTurns])
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const loadingOlder = useSession(s => s.loadingOlder)
  const historyLoadStatus = useSession(s => s.historyLoadStatus)
  const historyWasPartial = useSession(s => s.historyWasPartial)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: OpenFileOptions) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void (options === undefined ? openFile(path) : openFile(path, options)).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t('fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const retryFileOpen = useCallback(() => {
    if (fileOpenError !== null) requestOpenFile(fileOpenError.path)
  }, [fileOpenError, requestOpenFile])

  const inboxSteering = useMemo(
    () => inbox?.['next-step'].filter(message => message.source.kind === 'user') ?? [],
    [inbox],
  )
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const [visibleSubmissions, lastInputTurn] = useMemo(() => {
    if (pendingSubmissions.length === 0) return [pendingSubmissions, undefined] as const
    const observed = observedInputs(order, nodeStore)
    return [pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.rpcIds.has(submission.requestId)
    )), observed.lastInputTurn] as const
  }, [pendingSubmissions, order, nodeStore])
  const pendingInputs = useMemo(() => {
    const local = new Map(visibleSubmissions.map(submission => [submission.requestId, submission]))
    // Admitted local identities outlive their bubbles until the Inbox claim watermark.
    const localIds = new Set(pendingSubmissions.filter(submission => submission.placement !== 'queued')
      .map(submission => submission.requestId))
    const pending = inboxSteering.flatMap<PendingInput>((item) => {
      const source = item.source
      if (source.kind !== 'user' || !('rpcId' in source)) return [item]
      const submission = local.get(source.rpcId)
      if (submission === undefined) return localIds.has(source.rpcId) ? [] : [item]
      local.delete(source.rpcId)
      return [submission]
    })
    return [...pending, ...local.values()]
  }, [inboxSteering, pendingSubmissions, visibleSubmissions])
  const deferCollapse = deferCompletedTurns
    && !pendingInputs.some(item => 'requestId' in item && item.placement === 'transcript')

  // Before the owning Step arrives, page-leading context can still have a Session location.
  // Apply the adjacent partial Turn's fold until the next page resolves that location.
  let prefix = 0
  if (foldCompleted && historyLoadStatus !== 'error' && (hasMore || historyWindow?.pending)) {
    for (const key of order) {
      const node = nodeStore.get(key)
      if (node?.kind !== 'context' || node.location.kind !== 'session') break
      prefix++
    }
  }
  const owner = prefix > 0 ? order[prefix] : undefined
  const process = owner === undefined ? undefined : nodeStore.processSource(owner).getSnapshot()
  const ownerNode = owner === undefined ? undefined : nodeStore.get(owner) as ChatNode | undefined
  const latest = process?.turn === latestTurn
  const open = useStore(state => process !== undefined && turnProcessOpen(state, process.spec, latest && deferCollapse))
  const midTurn = ownerNode?.location.kind === 'step' && ownerNode.location.step.step > 1
  // A partial live Turn can lack an answer boundary. Only its unassigned prefix waits for the owning Step.
  const deferPrefix = process !== undefined && !process.turnStarted && !process.hasInterleavedInput && !open
    && (process.turnClosed ? !turnProcessLockedOpen(ownerNode) && !(latest && turnProcessAlwaysOpen(ownerNode)) : midTurn)
  const start = deferPrefix && prefix < renderBounds.end ? Math.max(renderBounds.start, prefix) : renderBounds.start
  const renderOrder = useMemo(
    () => start === 0 && renderBounds.end === order.length
      ? order
      : order.slice(start, renderBounds.end),
    [order, renderBounds.end, start],
  )
  const visibleNodeKeys = useMemo(() => new Set(renderOrder), [renderOrder])

  const renderControlState = useRef({
    order, renderBounds, renderOrder, groupedView, sessionId, turnNavigationItems, railItems, historyWindow, activeRenderWindow,
  })
  useLayoutEffect(() => {
    renderControlState.current = {
      order, renderBounds, renderOrder, groupedView, sessionId, turnNavigationItems, railItems, historyWindow, activeRenderWindow,
    }
  })
  const beforeLoadOlder = useCallback(() => {
    const { order, renderBounds, sessionId } = renderControlState.current
    const retained = renderWindowAnchor(order, sessionId, renderBounds, true)
    if (retained !== null) pendingHistoryAnchor.current = { sessionId, key: retained.firstKey, retained }
  }, [])
  const revealEarlier = useCallback((): boolean => {
    const { order: currentOrder, renderBounds: currentBounds, sessionId: currentSession,
      historyWindow: currentHistoryWindow } = renderControlState.current
    const next = earlierRenderWindow(currentOrder.length, currentBounds)
    if (next !== null) {
      const anchor = renderWindowAnchor(currentOrder, currentSession, next, true)
      if (anchor !== null) {
        setRenderWindow(anchor)
        return true
      }
    }
    if (currentHistoryWindow === undefined) return false
    const previous = pendingHistoryAnchor.current
    beforeLoadOlder()
    if (pendingHistoryAnchor.current !== null) pendingHistoryAnchor.current = {
      ...pendingHistoryAnchor.current, localRevision: currentHistoryWindow.revision,
    }
    if (currentHistoryWindow.expandOlder()) return true
    pendingHistoryAnchor.current = previous
    return false
  }, [beforeLoadOlder])
  const revealTurn = useCallback((turn: number, requestKey?: string): boolean => {
    const { order: currentOrder, renderBounds: currentBounds, sessionId: currentSession,
      turnNavigationItems: currentTurns } = renderControlState.current
    const key = requestKey ?? currentTurns.find(item => item.turn === turn)?.anchorKey
    if (key === undefined) return false
    const index = currentOrder.indexOf(key)
    if (index < 0 || (index >= currentBounds.start && index < currentBounds.end)) return false
    const next = anchoredRenderWindow(currentOrder.length, index, CHAT_RENDER_WINDOW_NODES,
      Math.floor(CHAT_RENDER_WINDOW_NODES / 3))
    const anchor = renderWindowAnchor(currentOrder, currentSession, next)
    if (anchor === null) return false
    setRenderWindow(anchor)
    return true
  }, [])
  const revealThrough = useCallback((turn: number, seq: SessionSeq): boolean => {
    const { order: currentOrder, renderBounds: currentBounds, sessionId: currentSession,
      railItems: currentRailItems, historyWindow: currentHistoryWindow } = renderControlState.current
    const target = currentRailItems.find(item => item.turn === turn)
    if (target === undefined || target.anchor.seq !== seq) return false
    if (target.anchor.kind === 'loaded') {
      const index = currentOrder.indexOf(target.anchor.key)
      if (index >= currentBounds.start && index < currentBounds.end) return false
      if (index >= 0) {
        const next = anchoredRenderWindow(currentOrder.length, index, CHAT_RENDER_WINDOW_NODES,
          Math.floor(CHAT_RENDER_WINDOW_NODES / 3))
        const anchor = renderWindowAnchor(currentOrder, currentSession, next)
        if (anchor !== null) {
          setRenderWindow(anchor)
          return true
        }
      }
    }
    return currentHistoryWindow?.revealThrough(turn, seq) ?? false
  }, [])
  const readerPositionChanged = useCallback((position: ChatScrollPosition | null) => {
    localReader.current = { sessionId, position }
    const pending = pendingHistoryAnchor.current
    if (pending === null) return
    if (pending.sessionId !== sessionId || position === null) {
      pendingHistoryAnchor.current = null
      return
    }
    let key = position.windowAnchorKey ?? position.anchorKey
    if (key.startsWith('group:')) {
      const { groupedView: view, renderOrder: mounted } = renderControlState.current
      const members = view?.groupSource(key.slice('group:'.length) as GroupKey).getSnapshot()?.members
      const memberKeys = new Set(members?.map(member => member.key) ?? [])
      // The group identity can name a member far outside the mounted slice.
      const mountedMember = mounted.find(nodeKey => memberKeys.has(nodeKey as NodeKey))
      if (mountedMember === undefined) return
      key = mountedMember
    }
    pendingHistoryAnchor.current = { ...pending, key }
  }, [sessionId])
  const historyPageStarted = useCallback(() => {
    const pending = pendingHistoryAnchor.current
    const pageId = readHistoryPageId?.()
    if (pending !== null && pending.sessionId === sessionId && pageId !== undefined) {
      pendingHistoryAnchor.current = { ...pending, pageId }
    }
  }, [readHistoryPageId, sessionId])
  const beforeConsumeOlder = useCallback((position: ChatScrollPosition | null) => {
    const pageId = readHistoryPageId?.()
    if (pageId === undefined) return
    const pending = pendingHistoryAnchor.current
    if (pending?.sessionId !== sessionId || pending.pageId !== pageId || pending.retained === undefined) {
      beforeLoadOlder()
      historyPageStarted()
    }
    if (position !== null) readerPositionChanged(position)
  }, [beforeLoadOlder, historyPageStarted, readHistoryPageId, readerPositionChanged, sessionId])
  const advanceRenderWindow = useCallback((): boolean => {
    const { order: currentOrder, renderBounds: currentBounds, sessionId: currentSession } = renderControlState.current
    const next = laterRenderWindow(currentOrder.length, currentBounds)
    if (next === null) return false
    const history = renderControlState.current.activeRenderWindow?.history !== undefined
    const anchor = renderWindowAnchor(currentOrder, currentSession, next, history)
    if (anchor === null) return false
    setRenderWindow(anchor)
    return true
  }, [])
  const hasMoreForUi = hasMore || localHistory
  const lastKey = order.at(-1) ?? null
  const latestSteering = pendingInputs.findLast(item => 'source' in item)
  const steeringId = latestSteering?.source.kind === 'user' && 'rpcId' in latestSteering.source
    ? latestSteering.source.rpcId : latestSteering?.id ?? null
  const waitingForSavedAnchor = savedPosition !== null && order.length === 0
  const scroll = useChatScroll({
    isOpen: openState === 'open' && !waitingForSavedAnchor,
    sessionId,
    renderedHead: order[renderBounds.start] ?? null,
    order, renderOrder, firstSeq, lastKey, running, loadingOlder, historyLoadStatus, hasMore, localHistory, historyRevision,
    chatScroll: localChatScroll, loadOlder, consumeOlder, loadThrough,
    revealEarlier, revealTurn, revealThrough, beforeLoadOlder, historyPageStarted, beforeConsumeOlder,
    readerPositionChanged, deferCompletedTurns,
    historyPagePending: pendingPage?.sessionId === sessionId && pendingPage.pageId !== undefined,
    historyPagePosition: readerForRender.position,
    historyPageCommitted,
    historyPageInvalidated: pendingPageResult === 'invalidated' || pendingPageResult === 'error',
    historyPageReplacedInvalidated: replacedPageResult === 'invalidated' || replacedPageResult === 'error',
    renderedGlobalTail: renderBounds.end === order.length,
    advanceRenderWindow,
    lastIsUser: lastKey !== null && nodeStore.get(lastKey)?.kind === 'user',
    steeringId,
    submissionId: visibleSubmissions.at(-1)?.requestId ?? null,
    submissionSteers: visibleSubmissions.at(-1)?.placement === 'steering',
    loadedTurns: turnNavigationItems,
    transcriptView,
  })
  const { listRef, navigateToTurn } = scroll
  useLayoutEffect(() => onRevealRequest?.((owner, turn, seq) => {
    if (owner !== sessionId || openState !== 'open') return undefined
    const key = renderControlState.current.order.find((candidate) => {
      const node = nodeStore.get(candidate)
      return node?.kind === 'user' && node.anchorSeq === seq
        && (node.location.kind === 'turn' || node.location.kind === 'step') && node.location.turn.turn === turn
    })
    if (key === undefined) return undefined
    return navigateToTurn({ turn, anchor: { kind: 'request', key } }) || undefined
  }), [navigateToTurn, nodeStore, onRevealRequest, openState, sessionId])
  const turnFiles = useMemo(() => {
    if (inheritedFolded) return undefined
    const groups = turnFileGroups(turnOutline)
    if (!groups.length) return undefined
    return {
      groups,
      open: requestOpenFile,
      navigate(turn: number) {
        const item = renderControlState.current.railItems.find(row => row.turn === turn)
        if (item) navigateToTurn(item)
      },
    }
  }, [inheritedFolded, turnOutline, requestOpenFile, navigateToTurn])
  const focusTranscript = useCallback(() => { listRef.current?.focus({ preventScroll: true }) }, [listRef])
  const returnToBottom = useCallback(() => {
    if (savedAnchor.current?.sessionId === sessionId) savedAnchor.current = { sessionId, key: null }
    setRenderWindow(current => current?.history === 'tail' ? current : null)
    scroll.returnToBottom()
  }, [scroll.returnToBottom, sessionId])
  useLayoutEffect(() => {
    const previous = previousHistory.current
    let rangeUpdated = false
    if (previous.sessionId !== sessionId) {
      if (pendingHistoryAnchor.current?.sessionId !== sessionId) pendingHistoryAnchor.current = null
      setRenderWindow(null)
      rangeUpdated = true
    } else if (historyChanged || historyPageCommitted) {
      if (committedWindow !== null) {
        setRenderWindow(committedWindow)
        rangeUpdated = true
      }
      pendingHistoryAnchor.current = null
      if (sharedPage !== undefined && sharedPage.id !== pendingPage?.pageId
        && sharedPage.id !== observedSharedPage.current.pageId) retrySharedPage(value => value + 1)
    } else if (pendingPageResult === 'error' || pendingPageResult === 'invalidated') {
      pendingHistoryAnchor.current = null
      if (sharedPage !== undefined && sharedPage.id !== pendingPage?.pageId
        && sharedPage.id !== observedSharedPage.current.pageId) retrySharedPage(value => value + 1)
    }
    previousHistory.current = { sessionId, firstSeq, orderLength: order.length }

    if (rangeUpdated || openState !== 'open') return
    if (scroll.followingTail) {
      if (renderWindow !== null && renderWindow.sessionId === sessionId && renderWindow.history !== 'tail') setRenderWindow(null)
    } else if ((renderWindow === null || renderWindow.sessionId !== sessionId) && renderOrder.length > 0) {
      setRenderWindow(renderWindowAnchor(order, sessionId, renderBounds))
    }
  }, [
    committedWindow, firstSeq, historyChanged, historyPageCommitted, pendingPage, pendingPageResult, sharedPage?.id,
    openState, order, renderBounds,
    renderOrder.length, renderWindow, scroll.followingTail, sessionId,
  ])
  const interactionSurfaceRef = useRef<HTMLDivElement>(null)
  const interactionIds = useInteractionIds(ids => ids)
  const textInteraction = useTextInteraction(scroll.columnRef, interactionSurfaceRef, dispatchInteraction, interactionIds)
  const flowContext = useMemo<ChatFlowHookContext>(() => ({ motion: scroll.motion }), [scroll.motion])

  return (
    <div className={css.frame}>
      {scroll.initialized && (
        <TurnNavigator
          items={railItems}
          activeTurn={scroll.activeTurn}
          busyTurn={scroll.busyTurn}
          onNavigate={scroll.navigateToTurn}
          onHiddenBlur={focusTranscript}
          t={t}
        />
      )}
      <ChatAside renderSlot={renderSlot} turnFiles={turnFiles} />
      <div className={css.root} data-chat-following-tail={scroll.followingTail ? '' : undefined}
        data-conversation-overscroll="none" data-conversation-scroll-anchor={scroll.followingTail ? 'none' : undefined}>
        <div ref={listRef} className={css.scroll} tabIndex={-1}>
          <div ref={scroll.columnRef} className={css.column} data-chat-flow=""
            data-chat-motion={deferCompletedTurns && scroll.initialized
              && (running || motionTail || pendingInputs.length > 0) ? '' : undefined}>
            {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
            {openState === 'error' && openError !== null && (
              <div className={css.openError}>
                {t('chat.loadError', { message: openError.message, code: openError.code })}
              </div>
            )}
            {!chainMode && !inheritedFolded && (hasMoreForUi || historyWasPartial) && (
              <div className={css.older} data-chat-history={historyLoadStatus}>
                <button type="button" disabled={!hasMoreForUi}
                  onClick={scroll.loadEarlier}>
                  {([
                    ['more', t('chat.loadOlder')],
                    ['loading', t('chat.loadingOlder')],
                    ['processing', t('chat.processingOlder')],
                    ['error', t('chat.retryOlder')],
                    ['start', t('chat.historyStart')],
                  ] as const).map(([state, label]) => {
                    const current = !hasMoreForUi ? 'start' : loadingOlder ? 'loading'
                      : historyLoadStatus === 'error' ? 'error'
                        : scroll.historyInputHeld ? 'more'
                          : scroll.historyProcessing ? 'processing' : 'more'
                    return <span key={state} aria-hidden={state !== current}
                      className={state === current ? undefined : css.historyHidden}>{label}</span>
                  })}
                </button>
              </div>
            )}
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={requestOpenFile}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              fileResources={fileResources}
              renderCode={renderCode}
            >
              {renderSlot('conversation.chat.flow', {
                entries, visibleOrder: renderOrder, visibleNodeKeys, pendingInputs, lastInputTurn, deferCollapse, latestTurn,
                cwd, openFile: requestOpenFile, inspectCall, inspectRequest, forkAt, loadImage,
              }, { hookContext: flowContext })}
            </MarkdownDelegateProvider>
            <div ref={interactionSurfaceRef} className={css.textInteraction} data-text-interaction-surface=""
              aria-hidden={textInteraction.active === null}>
              {textInteraction.active !== null && renderSlot('conversation.chat.text-interaction', {
                trigger: textInteraction.active.trigger, readText: textInteraction.readText,
                dismiss: textInteraction.dismiss, clearSelection: textInteraction.clearSelection,
              }, { entryKey: textInteraction.active.id })}
            </div>
            {/* No pending placeholders: questions (ui-user-questions) and approvals
                (ApprovalPanel) both take over the composer, so a flow card would
                double-render the same wait. */}
          </div>
          {/* Fold room is reclaimed by viewport scroll, content-growth, and display-mode policies. */}
          <div className={css.turnSpacer} data-chat-turn-spacer aria-hidden="true" />
        </div>
      </div>
      {!scroll.followingTail && (
        <div className={css.toBottomSlot}>
          <button
            type="button"
            className={css.toBottom}
            aria-label={t('chat.toBottom')}
            onClick={returnToBottom}
          >
            <IconChevronDownOutlineRegular size={16} />
          </button>
        </div>
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={retryFileOpen}
          t={t}
        />
      )}
    </div>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  message, busy, onClose, onRetry, t,
}: {
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t('fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}
