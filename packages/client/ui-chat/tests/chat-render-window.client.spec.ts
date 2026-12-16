import { describe, expect, it } from 'vitest'
import {
  CHAT_RENDER_WINDOW_NODES, anchoredRenderWindow, earlierRenderWindow, laterRenderWindow, renderWindowAnchor,
  resolveRenderWindow, savedAnchorIndex, tailRenderWindow,
} from '../src/client/chat/render-window.ts'

describe('bounded Chat render window', () => {
  it('keeps only the newest node budget in the initial projection', () => {
    expect(tailRenderWindow(8_851)).toEqual({ start: 8_611, end: 8_851 })
  })

  it('keeps a loaded anchor mounted when older history is prepended', () => {
    const order = Array.from({ length: 700 }, (_, index) => `node-${index}`)
    const anchor = renderWindowAnchor(order, 'session-a', { start: 460, end: 700 })
    expect(anchor).not.toBeNull()
    const prepended = [...Array.from({ length: 500 }, (_, index) => `older-${index}`), ...order]
    const index = prepended.indexOf(anchor?.firstKey ?? '')
    const range = anchoredRenderWindow(prepended.length, index, CHAT_RENDER_WINDOW_NODES,
      Math.floor(CHAT_RENDER_WINDOW_NODES * 0.75))
    expect(prepended.slice(range.start, range.end)).toContain(anchor?.firstKey)
    expect(range.end - range.start).toBe(CHAT_RENDER_WINDOW_NODES)
  })

  it('keeps the entire previous range when revealing older local nodes', () => {
    const current = { start: 600, end: 840 }
    const earlier = earlierRenderWindow(1_000, current)
    expect(earlier).toEqual({ start: 420, end: 840 })
    expect(earlier?.start).toBeLessThan(current.start)
    expect(earlier?.start).toBeGreaterThan(0)
    expect(earlier?.end).toBeLessThan(1_000)
    expect(earlierRenderWindow(1_000, { start: 0, end: 240 })).toBeNull()
  })

  it('advances an older bounded slice without treating its floor as the global tail', () => {
    expect(laterRenderWindow(1_000, { start: 580, end: 820 })).toEqual({ start: 640, end: 880 })
    expect(laterRenderWindow(1_000, { start: 760, end: 1_000 })).toBeNull()
  })

  it('resolves saved exact and split-node anchors before restore', () => {
    const order = ['node-a', 'node-b', 'node-c']
    expect(savedAnchorIndex(order, 'node-b')).toBe(1)
    expect(savedAnchorIndex(order, JSON.stringify(['node-b', 'assistant'] ))).toBe(1)
    expect(savedAnchorIndex(order, `group:${JSON.stringify(['process', 'node-b', 'reasoning'])}`)).toBe(1)
    expect(savedAnchorIndex(order, 'missing')).toBe(-1)
    expect(savedAnchorIndex(order, '[invalid')).toBe(-1)
  })

  it('keeps a reader anchor at the same window offset while a page is in flight and turns append', () => {
    const order = Array.from({ length: 700 }, (_, index) => `node-${index}`)
    const anchorIndex = 300
    const bounds = anchoredRenderWindow(order.length, anchorIndex, CHAT_RENDER_WINDOW_NODES,
      Math.floor(CHAT_RENDER_WINDOW_NODES * 0.75))
    const anchor = renderWindowAnchor(order, 'session-a', bounds)
    const offset = anchorIndex - bounds.start

    const appended = [...order, 'node-700', 'node-701']
    const afterAppend = resolveRenderWindow(appended, 'session-a', anchor)
    expect(afterAppend).toEqual(bounds)
    expect(anchorIndex - afterAppend.start).toBe(offset)

    const prepended = [...Array.from({ length: 120 }, (_, index) => `older-${index}`), ...appended]
    const afterPrepend = resolveRenderWindow(prepended, 'session-a', anchor)
    expect(prepended[afterPrepend.start]).toBe(anchor?.firstKey)
    expect(prepended.indexOf('node-300') - afterPrepend.start).toBe(offset)
    expect(afterPrepend.end - afterPrepend.start).toBeLessThanOrEqual(CHAT_RENDER_WINDOW_NODES)
  })

  it('resolves a long group anchor to a stable member and never to a prefix-similar node', () => {
    const order = Array.from({ length: 700 }, (_, index) => `node-${index}`)
    const group = `group:${JSON.stringify(['process', 'node-250', 'node-251', 'node-252'])}`
    expect(savedAnchorIndex(order, group)).toBe(250)
    expect(savedAnchorIndex(order, group)).toBe(savedAnchorIndex(
      [...Array.from({ length: 80 }, (_, index) => `older-${index}`), ...order], group) - 80)
    // The member is a group of many rows; its window must still mount it after the reader's slice moves.
    const bounds = anchoredRenderWindow(order.length, 250, CHAT_RENDER_WINDOW_NODES,
      Math.floor(CHAT_RENDER_WINDOW_NODES * 0.75))
    expect(order.slice(bounds.start, bounds.end)).toEqual(expect.arrayContaining(['node-250', 'node-252']))
    expect(savedAnchorIndex(['node-2500'], `group:${JSON.stringify(['process', 'node-250'])}`)).toBe(-1)
    expect(savedAnchorIndex(order, `group:${JSON.stringify(['process', 'removed'])}`)).toBe(-1)
    expect(savedAnchorIndex(order, 'group:[not-json')).toBe(-1)
  })

  it('renders empty and short sessions completely despite a stale anchor', () => {
    const anchor = { sessionId: 'session-a', firstKey: 'node-1', lastKey: 'node-2' }
    expect(resolveRenderWindow([], 'session-a', anchor)).toEqual({ start: 0, end: 0 })
    expect(resolveRenderWindow(['node-0', 'node-1', 'node-2'], 'session-a', anchor))
      .toEqual({ start: 0, end: 3 })
  })

  it('falls back to the current tail when an anchor is missing or belongs to another session', () => {
    expect(resolveRenderWindow(['new-a', 'new-b'], 'session-a', {
      sessionId: 'session-a', firstKey: 'removed', lastKey: 'also-removed',
    })).toEqual({ start: 0, end: 2 })
    const order = Array.from({ length: 300 }, (_, index) => `node-${index}`)
    expect(resolveRenderWindow(order, 'session-b', {
      sessionId: 'session-a', firstKey: 'node-0', lastKey: 'node-239',
    })).toEqual({ start: 60, end: 300 })
  })
})


it('pages both directions through more than 240 nodes and keeps historical windows stable on append', () => {
  const order = Array.from({ length: 1_000 }, (_, index) => `node-${index}`)
  let range = tailRenderWindow(order.length)
  while (range.start > 0) {
    const next = earlierRenderWindow(order.length, range)
    expect(next).not.toBeNull()
    if (next === null) throw new Error('Older rows became unreachable')
    expect(next.end).toBe(range.end)
    expect(next.start).toBeLessThan(range.start)
    range = next
  }
  const anchor = renderWindowAnchor(order, 'session-a', range)
  const appended = [...order, 'node-1000']
  expect(resolveRenderWindow(appended, 'session-a', anchor)).toEqual(range)
  while (range.end < appended.length) {
    const next = laterRenderWindow(appended.length, range)
    expect(next).not.toBeNull()
    if (next === null) throw new Error('Newer rows became unreachable')
    expect(next.start).toBe(range.start)
    expect(next.end).toBeGreaterThan(range.end)
    range = next
  }
  expect(appended.slice(range.start, range.end).at(-1)).toBe('node-1000')
  expect(range).toEqual({ start: 0, end: appended.length })
  expect(resolveRenderWindow(appended, 'session-a', null)).toEqual(tailRenderWindow(appended.length))
})
