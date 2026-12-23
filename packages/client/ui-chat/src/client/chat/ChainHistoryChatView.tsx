// Read-only transcript segment inside one continuous model-switch chain. It
// renders the existing Chat rows without owning a scrollport, turn rail, or
// input surface; the chain's current head keeps those interactive seats.
import { useCallback, useMemo } from 'react'
import type { NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  FenceCodeBlock, MarkdownDelegateProvider,
  type MarkdownDelegateFenceInfo, type MarkdownMenuTarget,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { fileAddressFor, fileMediaUrl, resolveWorkspacePath, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { ChatFlowHookContext, ChatFlowOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { FlowMotionRows } from './flow-motion.ts'
import { markdownLabels } from '../markdown-labels.ts'
import css from './ChatView.module.css'

const NO_PENDING_INPUTS: ChatFlowOwnerProps['pendingInputs'] = []

const STATIC_MOTION: FlowMotionRows = {
  collapse(_element, done) { done() },
  reveal() {},
  cancelMotion() {},
}

const STATIC_FLOW_CONTEXT: ChatFlowHookContext = { motion: STATIC_MOTION }

/**
 * Render one historical chain segment using the Chat flow rows it already
 * assembled. The surrounding chain owns scrolling, paging, and the composer.
 * @param props - Chat view props bound to the historical segment's Session scope.
 * @returns the segment transcript rows without independent view chrome.
 */
export function ChainHistoryChatView({
  sessionId, useChat, useConversation, useSessions, renderSlot,
  openFile, openExternalLink, resolveFilePath, useContextMenu, useResource,
  loadImage, inspectCall, inspectRequest, forkAt, useFilePathBase, t, fileDrag,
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
  const groupedEntries = useConversation(snapshot => snapshot.views.grouped('chat')?.entries)
  const entries = useMemo<readonly RenderEntry[]>(() => groupedEntries
    ?? order.map(key => ({ kind: 'node', key: key as NodeKey })), [groupedEntries, order])
  const turnNavigationItems = useChat(s => s.navigation.items())
  const latestTurn = turnNavigationItems.at(-1)?.turn ?? null
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  const directory = useSessions(s => selectSessionDirectory(s, sessionId))
  const filePathBase = useFilePathBase(value => value)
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
  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => renderSlot('conversation.chat.markdown.fence', fence, {
    entryKey: fence.lang,
    children: (
      <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={codeLabels} diff={false} />
    ),
  }), [renderSlot, codeLabels])
  const open = useCallback((path: string, options?: { readonly line?: number }) => {
    void openFile(path, options)
  }, [openFile])
  return (
    <div className={css.frame} data-chain-segment-view="history">
      <div className={css.root}>
        <div className={css.scroll} tabIndex={-1}>
          <div className={css.column} data-chat-flow="">
            <MarkdownDelegateProvider
              getTriggerProps={getMarkdownTriggerProps}
              openFile={open}
              openExternalLink={openExternalLink}
              fileImages={fileImages}
              fileResources={fileResources}
              renderCode={renderCode}
            >
              {renderSlot('conversation.chat.flow', {
                entries,
                visibleOrder: order,
                pendingInputs: NO_PENDING_INPUTS,
                lastInputTurn: undefined,
                deferCollapse: false,
                latestTurn,
                cwd,
                openFile: open,
                inspectCall,
                inspectRequest,
                forkAt,
                loadImage,
              }, { hookContext: STATIC_FLOW_CONTEXT })}
            </MarkdownDelegateProvider>
          </div>
        </div>
      </div>
    </div>
  )
}
