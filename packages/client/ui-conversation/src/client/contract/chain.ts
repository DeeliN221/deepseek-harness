/** Model-switch chain presentation and navigation types shared across Conversation packages. */
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Older model-switch segments retained for one continuous conversation timeline. */
    relayChain: unknown
  }
}

/** One displayed segment inside a model-switch chain. */
export interface RelayChainSegmentView {
  /** Session identity of the segment. */
  readonly id: SessionId
  /** Durable or fallback display title used by the boundary label. */
  readonly title: string
  /** Model and engine kind displayed on the model-switch boundary. */
  readonly modelLabel?: string
  /** Whether the registry archive set holds this segment. */
  readonly archived: boolean
  /** Whether the segment has no turn yet. */
  readonly blank: boolean
  /** Whether this segment is the chain head that receives input. */
  readonly isHead: boolean
  /** Whether this segment is the chain root. */
  readonly isRoot: boolean
  /** Whether the segment inherits its relay predecessor's history and folds that prefix. */
  readonly inheritedPrefix: boolean
  /**
   * Retained Session reference used to render a non-current segment under an
   * explicit `SessionProvider`; absent for the current Session scope.
   */
  readonly reference?: SessionReference
}

/** Observable state of the model-switch chain one Session view belongs to. */
export interface RelayChainPresentation {
  /** Session whose chain was requested. */
  readonly requestedId: SessionId
  /** Root Session of the chain. */
  readonly root: SessionId
  /** Effective head Session that receives input and operations. */
  readonly head: SessionId
  /** Display segments in root-to-head order. */
  readonly segments: readonly RelayChainSegmentView[]
  /** Whether this Session displays a multi-segment chain instead of the single-Session path. */
  readonly active: boolean
  /** Whether every chain member is archived, making the chain read-only. */
  readonly readOnly: boolean
  /** Aggregated conversation title, preferring the latest non-empty segment title. */
  readonly title: string
  /** Older segment navigation requested for this chain, until consumed. */
  readonly locateSegmentId?: SessionId
  /** Oldest displayed segment whose unloaded history the chain control loads next. */
  readonly olderSegmentId?: SessionId
  /** Whether the oldest loadable segment is currently requesting an older page. */
  readonly historyLoading: boolean
}

/**
 * Request revealing one older chain segment after navigation opened its head.
 * @param payload - head Session and the segment to locate.
 * @mode emit
 */
declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Reveal one older model-switch segment after navigation resolved its chain head.
     * @param payload - head Session and the segment to reveal.
     * @mode emit
     */
    'conversation/chain-locate'(payload: {
      readonly sessionId: SessionId
      readonly segmentId: SessionId
    }): void
  }
}
