// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'
import { earlierRenderWindow, laterRenderWindow } from '../src/client/chat/render-window.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'

function fixture(overrides: Partial<ChatNavigationInput> = {}) {
  const viewport = new ChatViewport()
  const prepend = vi.spyOn(viewport, 'beginHistoryPrepend')
  const locate = vi.spyOn(viewport, 'capturePosition').mockReturnValue(null)
  const reading = new ChatReading(viewport, { read: () => null, save: () => {} }, {
    initialized: true, followingTail: false, activeTurn: 1,
  }, () => {}, new ScrollFollow(false, 24))
  const loadOlder = vi.fn()
  const consumeOlder = vi.fn(() => true)
  const onIntent = vi.fn()
  let input: ChatNavigationInput = {
    isOpen: true, firstSeq: SessionSeq(20), hasMore: true, loadingOlder: false,
    historyLoadStatus: 'idle', loadOlder, consumeOlder, loadThrough: async () => {}, ...overrides,
  }
  const navigation = new ChatNavigation(viewport, reading, input, () => {}, onIntent)
  const check = () => {
    navigation.requestHistoryCheck()
    vi.advanceTimersByTime(20)
  }
  const update = (patch: Partial<ChatNavigationInput>) => {
    input = { ...input, ...patch }
    navigation.setInput(input)
  }
  const ready = () => update({ historyLoadStatus: 'pendingConsumption' })
  return { viewport, navigation, reading, loadOlder, consumeOlder, onIntent, check, ready, update, prepend, locate }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('history loading intent', () => {
  it('never starts or consumes a page for reader movement alone', () => {
    const h = fixture()
    // Every event-driven check a scrolling reader produces without a click.
    h.check()
    h.navigation.readerMoved(true)
    h.navigation.readerSampled({ position: null, movedByReader: true, followingTail: false })
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    expect(h.onIntent).not.toHaveBeenCalledWith('manual')
    h.navigation.dispose()
  })

  it('continues past an empty committed page only near the head with no gesture held', () => {
    const h = fixture()
    const near = vi.spyOn(h.viewport, 'nearHistoryStart', 'get').mockReturnValue(true)
    const held = vi.spyOn(h.viewport, 'historyInputHeld', 'get').mockReturnValue(false)
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    h.navigation.loadEarlier()
    h.check()
    h.ready()
    h.check()
    h.update({ historyLoadStatus: 'idle' })
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    held.mockReturnValue(true)
    h.update({ historyPageCommitted: true })
    h.check()
    held.mockReturnValue(false)
    near.mockReturnValue(false)
    h.update({ historyPageCommitted: false })
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    near.mockReturnValue(true)
    h.check()
    h.check()
    expect(h.loadOlder).toHaveBeenCalledTimes(2)
    h.ready()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledTimes(2)
    h.navigation.dispose()
  })

  it.each(['error', 'close', 'reset', 'cancel'] as const)('ends continuous paging on %s', (reason) => {
    const h = fixture({ renderedHead: 'new', localHistory: true, revealEarlier: () => true })
    vi.spyOn(h.viewport, 'nearHistoryStart', 'get').mockReturnValue(true)
    h.navigation.loadEarlier()
    h.update({ hasMore: true })
    h.check()
    expect(h.prepend).toHaveBeenCalledOnce()
    if (reason === 'error') h.update({ historyLoadStatus: 'error' })
    else if (reason === 'close') h.update({ isOpen: false })
    else h.navigation[reason]()
    h.update({ historyLoadStatus: 'idle', isOpen: true, renderedHead: 'older' })
    h.check()
    expect(h.prepend).toHaveBeenCalledOnce()
    expect(h.loadOlder).not.toHaveBeenCalled()
    h.navigation.dispose()
  })

  it('keeps the accepted page correction when the reader scrolls before it mounts', () => {
    const h = fixture({ localHistory: true, revealEarlier: () => true })
    h.navigation.loadEarlier()
    const cancel = vi.spyOn(h.viewport, 'cancelHistoryPrepend')
    h.navigation.readerInteracted()
    expect(cancel).not.toHaveBeenCalled()
    h.navigation.cancel()
    expect(cancel).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('requests one page when the history control is clicked', () => {
    const h = fixture()
    h.navigation.loadEarlier()
    expect(h.onIntent).toHaveBeenLastCalledWith('manual')
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    // A second frame before the page returns joins the request instead of duplicating it.
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    h.navigation.dispose()
  })

  it('consumes a prepared page only after the click that asks for it', () => {
    const h = fixture()
    h.ready()
    h.check()
    expect(h.consumeOlder).not.toHaveBeenCalled()
    h.navigation.loadEarlier()
    h.check()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it('joins a page already requested by another view when clicked', () => {
    const h = fixture()
    h.navigation.loadEarlier()
    h.check()
    h.ready()
    const begin = vi.spyOn(h.viewport, 'beginManualPaging')
    h.check()
    expect(h.loadOlder).toHaveBeenCalledOnce()
    expect(begin).toHaveBeenCalledOnce()
    expect(h.consumeOlder).toHaveBeenCalledOnce()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it('reveals already-loaded rows on a click before spending a Host page', () => {
    let available = false
    let bounds = { start: 180, end: 420 }
    const h = fixture({ revealEarlier: () => {
      if (!available) return false
      const next = earlierRenderWindow(1_000, bounds)
      if (next === null) return false
      bounds = next
      return true
    } })
    h.navigation.loadEarlier()
    // The reader's row is captured before the window moves, so the mounted rows land
    // on the same screen position.
    expect(h.prepend).toHaveBeenCalledOnce()
    available = true
    h.check()
    expect(bounds).toEqual({ start: 0, end: 420 })
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    expect(h.loadOlder).not.toHaveBeenCalled()
    h.navigation.dispose()
  })

  it('releases the click when remote history is exhausted and nothing local remains', () => {
    const h = fixture({ hasMore: false })
    h.navigation.loadEarlier()
    h.check()
    expect(h.loadOlder).not.toHaveBeenCalled()
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    h.navigation.dispose()
  })

  it('releases the click when a local reveal follows it in the same history frame', () => {
    let available = false
    let bounds = { start: 180, end: 420 }
    const h = fixture({ revealEarlier: () => {
      if (!available) return false
      const next = earlierRenderWindow(1_000, bounds)
      if (next === null) return false
      bounds = next
      return true
    } })
    h.navigation.loadEarlier()
    available = true
    h.check()
    expect(bounds).toEqual({ start: 0, end: 420 })
    expect(h.onIntent).toHaveBeenLastCalledWith('none')
    expect(h.loadOlder).not.toHaveBeenCalled()
    const next = laterRenderWindow(1_000, bounds)
    if (next === null) throw new Error('Expected a later local window')
    bounds = next
    h.check()
    expect(bounds).toEqual({ start: 0, end: 480 })
    h.navigation.dispose()
  })

  it('does not consult the automatic consumption gates for an explicit click', () => {
    const viewport = new ChatViewport()
    const root = document.createElement('div')
    const inner = document.createElement('div')
    inner.dataset.stepProcessBody = ''
    root.append(inner)
    document.body.append(root)
    viewport.attach(root, root)
    vi.spyOn(viewport.motion, 'active').mockReturnValue(true)
    root.dispatchEvent(new Event('touchstart', { bubbles: true }))
    inner.dispatchEvent(new Event('scroll'))
    expect(viewport.historyInputHeld).toBe(true)
    viewport.detach()
    root.remove()
  })
})
