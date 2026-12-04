// @vitest-environment jsdom
/**
 * Reading-position contracts for history that arrives above the reader.
 *
 * History is loaded only from the history control, so every case here is a click:
 * the click captures the reader's row, the render window mounts the loaded rows
 * above that row, and the commit's measured one-shot correction puts the row back
 * on the screen offset it had. Rows are stacked at a fixed height and `scrollTop`
 * clamps like a browser so the numbers are meaningful rather than mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHAT_RENDER_WINDOW_NODES, earlierRenderWindow, historyRenderWindow,
} from '../src/client/chat/render-window.ts'
import type { ChatRenderWindowBounds } from '../src/client/chat/render-window.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'

const ROW = 4
const CLIENT = 200
/** Rows the clicked page keeps mounted below its anchor: the three-quarter window leaves one quarter. */
const BELOW = Math.floor(CHAT_RENDER_WINDOW_NODES / 4)

interface Transcript {
  readonly scroller: HTMLDivElement
  readonly viewport: ChatViewport
  readonly order: number
  readonly bounds: ChatRenderWindowBounds
  /** Rows prepended at the head of the loaded order: new index - offset = semantic row index. */
  mount: (bounds: ChatRenderWindowBounds, offset?: number) => void
  screenOffset: (index: number) => number
  scrollTo: (top: number) => void
  resize: () => void
  detach: () => void
}

const observers: Array<(entries: ResizeObserverEntry[]) => void> = []

beforeEach(() => {
  observers.length = 0
  class Observer implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      observers.push((entries) => { callback(entries, this) })
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', Observer)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

const keyOf = (index: number): string => `fixture:user:${1_000 + index}`

/** A stacked-row transcript: only the mounted window occupies height, like a real slice render. */
function makeTranscript(order: number, initial: ChatRenderWindowBounds): Transcript {
  const scroller = document.createElement('div')
  scroller.setAttribute('data-conversation-scroll', '')
  document.body.append(scroller)
  let bounds = initial
  let offset = 0
  let scrollTop = 0
  let mounted = bounds.end - bounds.start
  const rowIndex = new Map<Element, number>()
  const maxTop = (): number => Math.max(0, mounted * ROW - CLIENT)
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => CLIENT })
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => mounted * ROW })
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => { scrollTop = Math.max(0, Math.min(value, maxTop())) },
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this === scroller) return new DOMRect(0, 0, 500, CLIENT)
    const index = rowIndex.get(this)
    if (index === undefined) return new DOMRect(0, 0, 500, ROW)
    return new DOMRect(0, (index - bounds.start) * ROW - scrollTop, 500, ROW)
  })
  const mount = (next: ChatRenderWindowBounds, nextOffset = offset): void => {
    for (const row of rowIndex.keys()) row.remove()
    rowIndex.clear()
    bounds = next
    offset = nextOffset
    for (let index = next.start; index < next.end; index++) {
      const key = keyOf(index - offset)
      const row = document.createElement('div')
      row.setAttribute('data-chat-flow-key', key)
      row.setAttribute('data-chat-anchor-key', key)
      row.setAttribute('data-chat-paging-anchor', '')
      row.textContent = String(index)
      scroller.append(row)
      rowIndex.set(row, index)
    }
    mounted = next.end - next.start
    // A real browser clamps a shrinking scroller silently, without a reader movement.
    scrollTop = Math.max(0, Math.min(scrollTop, maxTop()))
  }
  mount(initial)
  const viewport = new ChatViewport()
  viewport.attach(scroller, scroller)
  return {
    scroller, viewport, order,
    get bounds() { return bounds },
    mount,
    screenOffset: (index: number) => (index - bounds.start) * ROW - scroller.scrollTop,
    scrollTo: (top: number) => { scroller.scrollTop = top },
    resize: () => {
      for (const fire of observers) fire([{ target: scroller } as unknown as ResizeObserverEntry])
    },
    detach: () => { viewport.detach(); scroller.remove() },
  }
}

describe('history that arrives above the reader', () => {
  it('keeps the clicked row still when the loaded page mounts above it', () => {
    const t = makeTranscript(1_000, { start: 760, end: 1_000 })
    t.resize()
    t.scrollTo(0)
    const anchorIndex = 760
    expect(t.screenOffset(anchorIndex)).toBe(0)

    // The click captures the reader's row before the page lands.
    expect(t.viewport.beginHistoryPrepend()).toBe(true)
    // The page commits: 500 older rows land at the head of the order, and ChatView
    // re-anchors with three quarters of the window kept above the retained row.
    const older = 500
    const anchorNewIndex = anchorIndex + older
    t.mount(historyRenderWindow(t.order + older, anchorNewIndex, Math.floor(CHAT_RENDER_WINDOW_NODES * 0.75)), older)
    expect(t.bounds).toEqual({ start: anchorNewIndex - 180, end: anchorNewIndex + BELOW })
    // The commit's measured correction is what keeps the row still.
    const landing = t.viewport.finishHistoryPrepend()
    const observed = { drift: t.screenOffset(anchorNewIndex), landing: landing !== null }
    t.detach()

    expect(observed).toMatchObject({ drift: 0, landing: true })
  })

  it('keeps the clicked row still when the click reveals already-loaded rows above it', () => {
    const t = makeTranscript(1_000, { start: 760, end: 1_000 })
    t.resize()
    t.scrollTo(0)
    const anchorIndex = 760
    expect(t.screenOffset(anchorIndex)).toBe(0)

    // The click captures the row, then mounts rows the bounded window had dropped.
    expect(t.viewport.beginHistoryPrepend()).toBe(true)
    const next = earlierRenderWindow(t.order, t.bounds, CHAT_RENDER_WINDOW_NODES)
    expect(next).toEqual({ start: 580, end: 820 })
    t.mount(next!)
    const grownAbove = (anchorIndex - next!.start) * ROW
    t.viewport.finishHistoryPrepend()
    const observed = { drift: t.screenOffset(anchorIndex), grownAbove, scrollTop: t.scroller.scrollTop }
    t.detach()

    expect(observed).toMatchObject({ drift: 0, grownAbove: 720, scrollTop: 720 })
  })

  it('mounts the newest part of the loaded page directly above the clicked row', () => {
    const t = makeTranscript(4_000, { start: 3_760, end: 4_000 })
    t.resize()
    t.scrollTo(0)
    expect(t.viewport.beginHistoryPrepend()).toBe(true)
    const older = 600
    const anchorNewIndex = 3_760 + older
    t.mount(historyRenderWindow(t.order + older, anchorNewIndex, Math.floor(CHAT_RENDER_WINDOW_NODES * 0.75)), older)
    t.viewport.finishHistoryPrepend()
    const mounted = [...t.scroller.querySelectorAll<HTMLElement>('[data-chat-flow-key]')]
      .map(row => Number(row.textContent))
    t.detach()

    // 180 inserted rows sit above the reader, and the quarter below keeps the page readable forward.
    expect(mounted[0]).toBe(anchorNewIndex - 180)
    expect(mounted).toContain(anchorNewIndex)
    expect(mounted.at(-1)).toBe(anchorNewIndex + BELOW - 1)
  })
})
