// @vitest-environment jsdom
/** History anchoring: one compensation per layout change, never a correction of the reader. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChatReading, type ChatReadingState } from '../src/client/chat/use-chat-reading.ts'
import { ScrollFollow, scrollMetrics } from '../src/client/chat/use-scroll-follow.ts'
import { ChatViewport } from '../src/client/chat/use-chat-viewport.ts'

const VIEWPORT = 400
const ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r', 's', 't']

/**
 * A scrollport whose rows follow scrollTop, with older rows mounting above the first row.
 * Panel writes are counted so a correction can be told apart from the reader's own movement.
 */
function fixture() {
  const scroller = document.createElement('div')
  scroller.setAttribute('data-conversation-scroll', '')
  const list = document.createElement('div')
  const column = document.createElement('div')
  column.dataset.chatFlow = ''
  list.append(column)
  scroller.append(list)
  document.body.append(scroller)

  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: undefined })

  let top = 0
  let prefix = 0
  const writes: number[] = []
  const rows: HTMLElement[] = []
  const docTop = (row: HTMLElement): number => rows.indexOf(row) * 60
  const content = (): number => rows.length * 60 + prefix
  const floor = (): number => Math.max(0, content() - VIEWPORT)
  Object.defineProperties(scroller, {
    clientHeight: { value: VIEWPORT },
    scrollHeight: { get: content },
    scrollTop: {
      get: () => top,
      set: (value: number) => { writes.push(value); top = Math.max(0, Math.min(value, floor())) },
    },
  })
  vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 500, VIEWPORT))
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -top, 500, Math.max(content(), VIEWPORT)))

  const viewport = new ChatViewport()
  viewport.attach(list, column)
  onTestFinished(() => {
    viewport.detach()
    scroller.remove()
    if (hitTest === undefined) Reflect.deleteProperty(document, 'elementsFromPoint')
    else Object.defineProperty(document, 'elementsFromPoint', hitTest)
    vi.restoreAllMocks()
  })

  const row = (key: string): HTMLElement => {
    const element = document.createElement('div')
    element.textContent = key
    element.dataset.chatNodeKey = key
    element.dataset.chatAnchorKey = key
    element.dataset.chatFlowKey = key
    element.dataset.chatPagingAnchor = ''
    column.append(element)
    rows.push(element)
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() =>
      new DOMRect(0, docTop(element) + prefix - top, 500, 60))
    return element
  }
  const screenTop = (element: HTMLElement): number => element.getBoundingClientRect().top
  // The Chat view holds the retained anchor still from its size observation, as production does.
  const observe = (): void => { viewport.preserve() }
  viewport.connect({ scroll: () => {}, scrollEnd: () => {}, resize: observe, interact: () => {} })
  return {
    scroller, list, column, viewport, row, screenTop, writes,
    top: () => top,
    /** Reader movement: the scrollport moves and the browser delivers one scroll event. */
    readScrollTo: (next: number) => {
      top = Math.max(0, Math.min(next, floor()))
      scroller.dispatchEvent(new Event('scroll'))
    },
    /** Older rows mount above the first row. */
    prepend: (height: number) => { prefix += height },
    /** One size observation; the scroll path reaches the same handler after a reader scroll. */
    observe,
    begin: (key: string) => {
      const anchor = rows.find(candidate => candidate.dataset.chatAnchorKey === key)
      if (anchor === undefined) throw new Error(`no row ${key}`)
      const anchorTop = screenTop(anchor)
      viewport.beginPreserving({ anchorKey: key, anchorTop, scrollTop: top })
      return anchorTop
    },
  }
}

it('keeps the reader scrolling while a history page is still pending', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  h.scroller.scrollTop = 200
  h.writes.length = 0
  const anchor = h.begin('c')
  expect(anchor).toBe(-80)

  // The page has not arrived yet; the reader keeps swiping up through the transcript.
  h.readScrollTo(320)

  expect(h.top()).toBe(320)
  expect(h.writes).toEqual([])
  expect(h.screenTop(h.column.children.item(2) as HTMLElement)).toBe(-200)
})

it('compensates an older page once, from wherever the reader stopped', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  h.scroller.scrollTop = 200
  h.begin('c')
  h.readScrollTo(320)
  h.writes.length = 0

  h.prepend(240)
  h.observe()

  expect(h.top()).toBe(560)
  expect(h.screenTop(h.column.children.item(2) as HTMLElement)).toBe(-200)
  expect(h.writes).toEqual([560])
})

it('does not correct again on later size observations', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  h.scroller.scrollTop = 200
  h.begin('c')
  h.readScrollTo(320)
  h.prepend(240)
  h.observe()
  h.writes.length = 0

  h.observe()
  h.observe()
  h.observe()

  expect(h.writes).toEqual([])
  expect(h.top()).toBe(560)
})

it('does not pull the reader back to a position stored a sample earlier', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  h.scroller.scrollTop = 200
  // The saved reading position trails the reader: the row has already moved 120px up.
  h.scroller.scrollTop = 320
  h.viewport.beginPreserving({ anchorKey: 'c', anchorTop: -140, scrollTop: 200 })
  h.writes.length = 0

  h.observe()

  expect(h.writes).toEqual([])
  expect(h.top()).toBe(320)
})

it('releases the tail as soon as the reader leaves the follow band', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  const states: ChatReadingState[] = []
  const follow = new ScrollFollow(true, 26)
  const reading = new ChatReading(
    h.viewport,
    { read: () => null, save: () => {} },
    { initialized: true, followingTail: true, activeTurn: null },
    (state) => { states.push(state) },
    follow,
  )
  onTestFinished(() => { reading.dispose() })
  // 120px above the floor: outside the 25px follow band, before the 500ms sample.
  h.scroller.scrollTop = 680

  reading.onScroll({ metrics: scrollMetrics(h.scroller), movedByReader: true })

  expect(reading.followingTail).toBe(false)
  expect(follow.active).toBe(false)
  expect(states.at(-1)?.followingTail).toBe(false)
})

it('keeps a movement inside the follow band pending for the sample', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  const follow = new ScrollFollow(true, 26)
  const reading = new ChatReading(
    h.viewport,
    { read: () => null, save: () => {} },
    { initialized: true, followingTail: true, activeTurn: null },
    () => {},
    follow,
  )
  onTestFinished(() => { reading.dispose() })
  // Inside the 25px band the documented contract keeps the movement pending.
  h.scroller.scrollTop = 790

  reading.onScroll({ metrics: scrollMetrics(h.scroller), movedByReader: true })

  expect(reading.followingTail).toBe(true)
  expect(reading.pending).toBe(true)
})

it('still follows content that arrives at the floor', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  const follow = new ScrollFollow(true, 26)
  const reading = new ChatReading(
    h.viewport,
    { read: () => null, save: () => {} },
    { initialized: true, followingTail: true, activeTurn: null },
    () => {},
    follow,
  )
  onTestFinished(() => { reading.dispose() })
  h.scroller.scrollTop = 800

  reading.onScroll({ metrics: scrollMetrics(h.scroller), movedByReader: false })

  expect(reading.followingTail).toBe(true)
  expect(follow.active).toBe(true)
})

it('does not pull the reader back to the top when the page commits after the reader moved', () => {
  const h = fixture()
  for (const key of ROWS) h.row(key)
  h.scroller.scrollTop = 0
  expect(h.viewport.beginHistoryPrepend()).toBe(true)
  // The reader swipes toward newer content while the older page is still in flight.
  h.readScrollTo(120)
  h.prepend(240)
  h.writes.length = 0

  h.viewport.finishHistoryPrepend()

  expect(h.top()).toBe(360)
  // The row keeps the offset the reader had already scrolled it to, and only the mounted page is
  // compensated; the reader is not pulled back to the top.
  expect(h.screenTop(h.column.children.item(0) as HTMLElement)).toBe(-120)
  expect(h.writes).toEqual([360])
})
