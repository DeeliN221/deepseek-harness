/** Turn jumps and history-prepend anchoring, independent of DOM measurement. */
import { useLayoutEffect, useState } from 'react'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { ChatScrollPosition, ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnRailItem } from './turn-rail-items.ts'
import type { ChatReading, ReadingSample } from './use-chat-reading.ts'
import type { ChatViewport, ViewportLanding } from './use-chat-viewport.ts'

/** History availability and loading operations for the committed Chat window. */
export interface ChatNavigationInput extends Pick<ChatViewSlotProps, 'loadOlder' | 'loadThrough' | 'consumeOlder'> {
  readonly firstSeq: ChatNode['anchorSeq'] | null
  readonly hasMore: boolean
  /** First mounted key changes when the render window expands within a loaded page. */
  readonly renderedHead?: string | null
  readonly historyPageCommitted?: boolean
  readonly localHistory?: boolean
  readonly loadingOlder: boolean
  readonly historyLoadStatus: SessionSnapshot['historyLoadStatus']
  readonly isOpen: boolean
  /** Reattempt local turn reveal after a Conversation history page commits. */
  readonly historyRevision?: number
  readonly beforeLoadOlder?: () => void
  /** Capture the Session-assigned identity after the request has started. */
  readonly historyPageStarted?: () => void
  /** Capture the reader and page when another view prepared the shared request. */
  readonly beforeConsumeOlder?: (position: ChatScrollPosition | null) => void
  readonly revealEarlier?: () => boolean
  /** Key-based fallback when no durable outline sequence is available. */
  readonly revealTurn?: (turn: number, requestKey?: string) => boolean
  /** Reveal a loaded Turn after matching its durable outline sequence. */
  readonly revealThrough?: (turn: number, seq: SessionSeq) => boolean
  /** Update the request's semantic anchor after reader movement. */
  readonly readerPositionChanged?: (position: ChatScrollPosition | null) => void
}

interface LocalLanding {
  readonly turn: number
  readonly seq: SessionSeq | undefined
  readonly requestKey: string | undefined
}

interface TurnJump {
  readonly turn: number
  readonly seq: SessionSeq
  phase: 'loading' | 'settled'
  landing: 'pending' | 'revealing' | 'landed' | 'interrupted'
  repageHead: ChatNavigationInput['firstSeq']
}

type HistoryIntent = 'none' | 'manual'

type NavigationViewport = Pick<ChatViewport,
  'preserving' | 'beginPreserving' | 'beginPaging' | 'stopPreserving' | 'preserve' | 'capturePosition'
  | 'scrollToTurn' | 'scrollToTurnAtOrAfter' | 'beginManualPaging'
  | 'beginHistoryPrepend' | 'cancelHistoryPrepend'>
  & Partial<Pick<ChatViewport, 'historyPosition' | 'nearHistoryStart' | 'historyInputHeld' | 'canScrollUp'>>
type NavigationReading = Pick<ChatReading,
  'pending' | 'followingTail' | 'pauseFollowing' | 'acceptNavigation' | 'preservePosition'>

/** Owns one replaceable turn jump and the anchor retained while history loads. */
export class ChatNavigation {
  private jump: TurnJump | null = null
  private localLanding: LocalLanding | null = null
  private settleFrame: number | null = null
  private historyFrame: number | null = null
  private historyIntent: HistoryIntent = 'none'
  private historyRequested = false
  private continuous = false
  private awaitingPrepend = false

  constructor(
    private readonly viewport: NavigationViewport,
    private readonly reading: NavigationReading,
    private input: ChatNavigationInput,
    private readonly onBusyTurn: (turn: number | null) => void,
    private readonly onHistoryIntent: (intent: HistoryIntent) => void = () => {},
  ) {}

  /**
   * Adopt committed history availability without starting a request.
   * @param input - history state from the latest committed render.
   */
  setInput(input: ChatNavigationInput): void {
    const previous = this.input
    this.input = input
    if (input.historyPageCommitted || previous.firstSeq !== input.firstSeq || previous.renderedHead !== input.renderedHead
      || previous.historyRevision !== input.historyRevision) this.awaitingPrepend = false
    if (previous.historyLoadStatus !== input.historyLoadStatus || previous.loadingOlder !== input.loadingOlder) {
      this.historyRequested = false
    }
    if (!input.isOpen || input.historyLoadStatus === 'error' || (!input.hasMore && !input.localHistory)) {
      this.stopHistory()
    }
  }

  private stopHistory(): void {
    this.continuous = false
    this.awaitingPrepend = false
    this.historyRequested = false
    this.setHistoryIntent('none')
  }

  /** Cancel navigation when opening a Chat view. */
  reset(): void {
    this.stopHistory()
    this.clearTask()
    this.onBusyTurn(null)
  }

  /** Cancel local callbacks; late history completions cannot revive a task. */
  dispose(): void {
    this.stopHistory()
    this.clearTask()
    if (this.historyFrame !== null) cancelAnimationFrame(this.historyFrame)
    this.historyFrame = null
  }

  /** Release the jump, paging anchor, and busy indicator without cancelling shared history I/O. */
  cancel(): void {
    this.stopHistory()
    this.releasePosition()
  }

  /** Following new input releases the anchor but keeps upward paging enabled in this view. */
  releasePosition(): void {
    this.setHistoryIntent('none')
    this.input.readerPositionChanged?.(null)
    this.clearTask()
    this.onBusyTurn(null)
  }

  /** Release a jump after reader input without cancelling an accepted history click. */
  readerInteracted(): void {
    this.clearTask(this.awaitingPrepend)
    this.onBusyTurn(null)
  }

  private clearTask(keepPrepend = false): void {
    this.cancelFrame()
    this.jump = null
    this.localLanding = null
    this.viewport.stopPreserving()
    if (!keepPrepend) this.viewport.cancelHistoryPrepend()
  }

  /**
   * Replace the current jump with an explicit turn selection.
   * @param item - loaded request, turn anchor or unloaded turn to fetch before landing.
   * @returns whether the target was reached or navigation could start.
   */
  readonly navigateToTurn = (item: TurnRailItem | { turn: number; anchor: { kind: 'request'; key: string } }): boolean => {
    this.cancel()
    const requestKey = item.anchor.kind === 'request' ? item.anchor.key : undefined
    if (item.anchor.kind !== 'unloaded') {
      const landing = this.viewport.scrollToTurn(item.turn, requestKey)
      if (landing !== null) {
        this.reading.acceptNavigation(landing)
        if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
        return true
      }
    }
    this.viewport.beginPreserving()
    this.reading.pauseFollowing()
    const target = { turn: item.turn, seq: item.anchor.kind === 'request' ? undefined : item.anchor.seq, requestKey }
    this.localLanding = target
    this.onBusyTurn(item.turn)
    if (this.revealLocal(target)) return true
    return this.finishLocalMiss(target)
  }

  private finishLocalMiss(target: LocalLanding): boolean {
    this.localLanding = null
    if (target.requestKey !== undefined) {
      this.cancel()
      return false
    }
    if (target.seq !== undefined) this.startRemoteJump(target.turn, target.seq)
    else this.finishWithoutSequence(target.turn)
    return true
  }

  /** Start paging at the reader's request and keep filling the space above their position. */
  readonly loadEarlier = (): void => {
    this.cancel()
    this.continuous = true
    this.setHistoryIntent('manual')
    this.reading.pauseFollowing()
    if (this.revealLocalHistory()) return
    if (this.input.historyLoadStatus === 'error') {
      this.historyRequested = true
      this.input.beforeLoadOlder?.()
      this.input.loadOlder()
      this.input.historyPageStarted?.()
    } else this.requestHistoryCheck()
  }

  private setHistoryIntent(intent: HistoryIntent): void {
    if (intent === this.historyIntent) return
    this.historyIntent = intent
    this.onHistoryIntent(intent)
  }

  private revealLocalHistory(): boolean {
    this.viewport.beginHistoryPrepend()
    if (this.input.revealEarlier?.() === true) {
      this.awaitingPrepend = true
      this.setHistoryIntent('none')
      return true
    }
    this.viewport.cancelHistoryPrepend()
    return false
  }

  /** Coalesce scroll and commit notifications. Waiting for a page never polls. */
  requestHistoryCheck(): void {
    if (!this.continuous || this.awaitingPrepend) return
    if (!this.input.isOpen || this.input.historyLoadStatus === 'error') return
    if (this.historyFrame !== null || typeof requestAnimationFrame !== 'function') return
    this.historyFrame = requestAnimationFrame(() => {
      this.historyFrame = null
      this.checkHistory()
    })
  }

  private checkHistory(): void {
    const input = this.input
    if (!this.continuous || this.awaitingPrepend) return
    if (this.historyIntent !== 'manual' && (!this.viewport.nearHistoryStart || this.viewport.historyInputHeld
      || (this.reading.followingTail && this.viewport.canScrollUp))) return
    if (!input.isOpen || this.jump !== null || this.historyRequested || input.loadingOlder) return
    if (input.historyLoadStatus === 'error') return
    if (input.historyLoadStatus === 'pendingConsumption') {
      this.viewport.beginManualPaging()
      this.reading.pauseFollowing()
      this.consumeHistory()
      return
    }
    if (this.revealLocalHistory()) return
    if (!input.hasMore) {
      this.stopHistory()
      return
    }
    input.beforeLoadOlder?.()
    this.historyRequested = true
    input.loadOlder()
    input.historyPageStarted?.()
  }

  /** Consume the prepared page once, keeping the captured reading anchor through the commit. */
  private consumeHistory(): void {
    this.input.beforeConsumeOlder?.(this.viewport.historyPosition?.() ?? null)
    this.historyRequested = true
    if (this.input.consumeOlder()) {
      this.awaitingPrepend = true
      this.setHistoryIntent('none')
    } else {
      this.stopHistory()
      this.viewport.cancelHistoryPrepend()
      this.viewport.stopPreserving()
    }
  }

  /**
   * Preserve reader ownership across pending history work.
   * @param movedByReader - whether a user caused the movement.
   */
  readerMoved(movedByReader: boolean): void {
    if (movedByReader && (this.input.loadingOlder || this.input.historyLoadStatus === 'pendingConsumption')
      && this.viewport.preserving) {
      this.input.readerPositionChanged?.(this.viewport.capturePosition())
    }
  }

  /**
   * Track reader movement and refresh any active paging anchor.
   * @param sample - settled reader position and follow state.
   */
  readerSampled(sample: ReadingSample): void {
    if (sample.movedByReader && this.jump?.landing === 'landed') this.jump.landing = 'interrupted'
    if (sample.followingTail) {
      this.input.readerPositionChanged?.(null)
      this.viewport.stopPreserving()
      return
    }
    if (!sample.movedByReader) return
    this.input.readerPositionChanged?.(sample.position)
    if ((this.input.loadingOlder || this.input.historyLoadStatus === 'pendingConsumption')
      && this.jump === null && sample.position !== null) {
      this.viewport.beginPreserving(sample.position)
    } else this.viewport.stopPreserving()
  }

  /**
   * Preserve one paging anchor after a commit or a later size change, regardless of head identity.
   * @returns whether the retained anchor handled the layout change.
   */
  contentCommitted(): boolean {
    if (this.reading.pending) return false
    if (this.localLanding !== null) {
      const target = this.localLanding
      const landing = this.viewport.scrollToTurn(target.turn, target.requestKey)
      if (landing !== null) {
        this.localLanding = null
        this.onBusyTurn(null)
        this.reading.acceptNavigation(landing)
        this.retainLandingDuringHistory(landing)
        return true
      }
      if (this.revealLocal(target)) {
        const retained = this.viewport.preserve()
        if (retained !== null) this.reading.preservePosition(retained)
        return true
      }
      this.finishLocalMiss(target)
      return true
    }
    const jump = this.jump
    if (jump?.landing === 'revealing') jump.landing = 'pending'
    if (this.landJump(false)) return true
    if (this.jump?.landing === 'revealing') {
      const retained = this.viewport.preserve()
      if (retained !== null) this.reading.preservePosition(retained)
      return true
    }
    if (!this.viewport.preserving) return false
    const landing = this.viewport.preserve()
    if (landing === null) return false
    this.reading.preservePosition(landing)
    return true
  }

  /** Land, retry, or complete the current jump against the committed window. */
  reconcile(): void {
    const jump = this.jump
    if (jump === null || this.reading.pending) return
    if (jump.phase === 'loading') {
      if (jump.landing === 'pending') this.landJump(false)
      return
    }
    if (this.input.loadingOlder) return
    if (this.landJump(true)) return
    if (jump.landing === 'revealing') return
    const uncovered = this.input.firstSeq === null || this.input.firstSeq > jump.seq
    if (uncovered && this.input.hasMore && jump.repageHead !== this.input.firstSeq) {
      jump.repageHead = this.input.firstSeq
      this.viewport.beginPreserving()
      this.request(jump)
      return
    }
    const fallback = this.viewport.scrollToTurnAtOrAfter(jump.turn)
    this.cancel()
    if (fallback !== null) this.reading.acceptNavigation(fallback)
  }

  private landJump(settle: boolean): boolean {
    const jump = this.jump
    if (jump === null) return false
    if (jump.landing === 'interrupted') {
      if (settle) { this.cancel(); return true }
      return false
    }
    const landing = this.viewport.scrollToTurn(jump.turn)
    if (landing === null) {
      if (this.input.revealThrough?.(jump.turn, jump.seq) === true
        || this.input.revealTurn?.(jump.turn) === true) {
        jump.landing = 'revealing'
        this.onBusyTurn(jump.turn)
      }
      return false
    }
    this.reading.acceptNavigation(landing)
    if (settle) this.cancel()
    else {
      this.viewport.beginPreserving(landing.position)
      jump.landing = 'landed'
    }
    return true
  }

  private revealLocal(target: LocalLanding): boolean {
    return (target.seq !== undefined
      && this.input.revealThrough?.(target.turn, target.seq) === true)
      || this.input.revealTurn?.(target.turn, target.requestKey) === true
  }

  private startRemoteJump(turn: number, seq: SessionSeq): void {
    const jump: TurnJump = {
      turn, seq, phase: 'loading', landing: 'pending', repageHead: null,
    }
    this.jump = jump
    this.onBusyTurn(turn)
    this.request(jump)
  }

  private finishWithoutSequence(turn: number): void {
    const fallback = this.viewport.scrollToTurnAtOrAfter(turn)
    this.onBusyTurn(null)
    if (fallback !== null) {
      this.reading.acceptNavigation(fallback)
      this.retainLandingDuringHistory(fallback)
    } else this.viewport.stopPreserving()
  }

  private retainLandingDuringHistory(landing: ViewportLanding): void {
    if (this.input.loadingOlder) this.viewport.beginPreserving(landing.position)
    else this.viewport.stopPreserving()
  }

  private request(jump: TurnJump): void {
    jump.phase = 'loading'
    const settled = (): void => {
      if (this.jump !== jump) return
      jump.phase = 'settled'
      this.cancelFrame()
      if (typeof requestAnimationFrame !== 'function') this.reconcile()
      else this.settleFrame = requestAnimationFrame(() => {
        this.settleFrame = null
        if (this.jump === jump) this.reconcile()
      })
    }
    void this.input.loadThrough(jump.seq).then(settled, settled)
  }

  private cancelFrame(): void {
    if (this.settleFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.settleFrame)
    this.settleFrame = null
  }
}

/**
 * Retain one navigation owner for the component's lifetime.
 * @param viewport - turn-aware DOM operations.
 * @param reading - reading and follow policy receiving navigation landings.
 * @param input - committed history state and load operations.
 * @returns the navigation owner and its visible busy turn.
 */
export function useChatNavigation(
  viewport: ChatViewport, reading: ChatReading, input: ChatNavigationInput,
): { navigation: ChatNavigation; busyTurn: number | null; historyPending: boolean; historyProcessing: boolean } {
  const [busyTurn, setBusyTurn] = useState<number | null>(null)
  const [historyIntent, setHistoryIntent] = useState<HistoryIntent>('none')
  const [navigation] = useState(() => new ChatNavigation(viewport, reading, input, setBusyTurn, setHistoryIntent))
  useLayoutEffect(() => { navigation.setInput(input) }, [navigation, input])
  useLayoutEffect(() => () => { navigation.dispose() }, [navigation])
  return { navigation, busyTurn, historyPending: historyIntent === 'manual', historyProcessing: historyIntent !== 'none' }
}
