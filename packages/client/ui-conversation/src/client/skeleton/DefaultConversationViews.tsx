import { useEffect, useRef } from 'react'
import type { ConversationSessionSlotProps } from '../contract/slots.ts'
import { conversationPhase } from '../contract/snapshot.ts'
import { resolveActiveView } from '../view-selection.ts'
import { restoredViewRequest } from '../stores.ts'
import css from './ConversationRoot.module.css'

const CHAT_VIEW_ID = 'chat'

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft persisted while blank Hero chrome is visible. A linear
 * model-switch chain renders its segments as one timeline, keeping the current
 * Session scope as the chain head for input and operations.
 * @param props - Strict Session input/store, view ledger, chain, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function DefaultConversationViews({
  view, sessionId, useSession, useConversation, useConversationViews, inputActions, useStore, actions,
  renderSlot, bindDraftPersistence, openView, useInspectCall, useInspectRequest,
  useRelayChain, loadOlderChain, clearChainLocate, SessionProvider, useSessionStatus, t,
}: ConversationSessionSlotProps) {
  const tabs = useConversationViews(value => value)
  const inspectCall = useInspectCall(value => value)
  const inspectRequest = useInspectRequest(value => value)
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const session = useSession(s => s)
  const conversation = useConversation(s => s)
  const chain = useRelayChain(s => s)
  const olderActive = useSessionStatus(statuses => chain.segments.some(segment =>
    segment.id !== sessionId
    && (statuses.get(segment.id)?.running === true
      || statuses.get(segment.id)?.pendingInteraction !== undefined)))
  const viewRequest = useStore(s => restoredViewRequest(s.viewRequest))
  const chainRoot = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const unbindDraftPersistence = bindDraftPersistence(actions.setDraft)
    inputActions.persistDraft()
    return () => { unbindDraftPersistence() }
    // The Session input owns content before this persistence writer is attached.
  }, [inputActions])

  const locateSegmentId = chain.locateSegmentId
  useEffect(() => {
    if (locateSegmentId === undefined) return
    const container = chainRoot.current
    if (container !== null) {
      for (const element of container.querySelectorAll<HTMLElement>('[data-chain-segment]')) {
        if (element.getAttribute('data-chain-segment') !== locateSegmentId) continue
        element.scrollIntoView({ block: 'start' })
        break
      }
    }
    clearChainLocate()
  }, [clearChainLocate, locateSegmentId])

  const viewId = view ?? active?.id
  const chainMode = chain.active && viewId === CHAT_VIEW_ID && chain.segments.length > 0

  if (!chainMode) {
    if (session.blank && conversationPhase(session, conversation) === 'blank') return null
    return (
      <div className={css.viewArea}>
        {viewId !== undefined && renderSlot('conversation.view', {
          inspectCall,
          inspectRequest,
          viewRequest,
          openView,
          completeViewRequest: actions.completeViewRequest,
        }, { only: viewId })}
      </div>
    )
  }

  const renderSegmentView = (
    segment: (typeof chain.segments)[number],
    role: 'head' | 'history',
  ) => renderSlot('conversation.view', {
    inspectCall,
    inspectRequest,
    viewRequest: role === 'head' ? viewRequest : null,
    openView,
    completeViewRequest: actions.completeViewRequest,
    chainSegment: { role, inherited: segment.inheritedPrefix },
  }, { only: role === 'history' ? CHAT_VIEW_ID : viewId })

  return (
    <div
      ref={chainRoot}
      className={css.viewArea}
      data-relay-chain={chain.root}
      data-relay-chain-head={chain.head}
    >
      {olderActive && (
        <div className={css.chainNotice} role="status" data-chain-notice="older-active">
          {t('chain.olderActive')}
        </div>
      )}
      {chain.readOnly && (
        <div className={css.chainNotice} role="status" data-chain-notice="read-only">
          {t('chain.readOnly')}
        </div>
      )}
      {chain.olderSegmentId !== undefined && (
        <div className={css.chainOlder} data-chain-history={chain.historyLoading ? 'loading' : 'idle'}>
          <button type="button" disabled={chain.historyLoading} onClick={loadOlderChain}>
            {t(chain.historyLoading ? 'chain.loadingOlder' : 'chain.loadOlder')}
          </button>
        </div>
      )}
      {chain.segments.map((segment, index) => (
        <section
          key={segment.id}
          className={css.chainSegment}
          data-chain-segment={segment.id}
          data-chain-role={segment.id === sessionId ? 'head' : 'history'}
        >
          {index > 0 && (
            <div className={css.chainBoundary} role="separator" data-chain-boundary="">
              <span className={css.chainBoundaryLine} aria-hidden />
              <span className={css.chainBoundaryCaption}>
                {t('chain.boundary', { model: segment.modelLabel ?? segment.title })}
              </span>
              <span className={css.chainBoundaryLine} aria-hidden />
            </div>
          )}
          {segment.id === sessionId
            ? renderSegmentView(segment, 'head')
            : (
              <SessionProvider session={segment.reference}>
                {renderSegmentView(segment, 'history')}
              </SessionProvider>
            )}
        </section>
      ))}
    </div>
  )
}
