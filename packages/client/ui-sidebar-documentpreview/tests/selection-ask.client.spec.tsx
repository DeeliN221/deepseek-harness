// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SelectionAsk } from '../src/client/SelectionAsk.tsx'

afterEach(() => {
  cleanup()
  document.getSelection()?.removeAllRanges()
})

function preview() {
  const onAsk = vi.fn()
  const container = { current: document.createElement('div') }
  const { unmount } = render(<>
    <div ref={container}>
      <code>{'  a\nb'}</code>
      <div data-pdf-text><span>abcdef</span></div>
      <svg />
    </div>
    <SelectionAsk container={container} onAsk={onAsk} label="Ask" />
    <p>outside</p>
  </>)
  const body = container.current
  const svg = body.querySelector('svg')!
  body.getBoundingClientRect = svg.getBoundingClientRect = () => new DOMRect(0, 0, 390, 600)
  return { body, svg, onAsk, unmount }
}

function select(start: Element, end = start): void {
  const range = document.createRange()
  range.setStart(start, 0)
  range.setEnd(end, end.childNodes.length)
  range.getBoundingClientRect = () => new DOMRect(300, 540, 80, 20)
  const selection = document.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  fireEvent(document, new Event('selectionchange'))
}

it('keeps code whitespace and quotes once without moving focus on pointer down', () => {
  const { body, onAsk } = preview()
  select(body.querySelector('code')!)
  const button = screen.getByRole('button', { name: 'Ask' })
  expect(button.style.left).toBe('338px')
  expect(button.style.top).toBe('488px')
  expect(fireEvent.pointerDown(button)).toBe(false)
  fireEvent.click(button)
  expect(onAsk.mock.calls).toEqual([['  a\nb', '  a\nb abcdef']])
  expect(screen.queryByRole('button')).toBeNull()
})

it('keeps touch actions away from the selection and dismisses on Escape, scroll and outside interaction', () => {
  const { body, unmount } = preview()
  const span = body.querySelector('span')!
  fireEvent(body, Object.assign(new Event('pointerdown', { bubbles: true }), { pointerType: 'touch' }))
  select(span)
  expect(screen.getByRole('button').style.top).toBe('8px')
  fireEvent.keyDown(body, { key: 'Escape' })
  expect(screen.queryByRole('button')).toBeNull()
  select(span)
  fireEvent.scroll(body)
  expect(screen.queryByRole('button')).toBeNull()
  select(span)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('button')).toBeNull()
  select(span)
  unmount()
  expect(screen.queryByRole('button')).toBeNull()
})

it('rejects selections crossing the preview edge or collapsed by the browser', () => {
  const { body } = preview()
  select(body, screen.getByText('outside'))
  expect(screen.queryByRole('button')).toBeNull()
  select(body.querySelector('span')!)
  document.getSelection()?.removeAllRanges()
  fireEvent(document, new Event('selectionchange'))
  expect(screen.queryByRole('button')).toBeNull()
})

it('quotes only the crossed glyphs of a reversed PDF stroke and ignores blank space', () => {
  const { svg, onAsk } = preview()
  const makeRange = document.createRange.bind(document)
  const ranges = vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = makeRange()
    range.getBoundingClientRect = () => new DOMRect(range.startOffset * 39, 50, (range.endOffset - range.startOffset) * 39, 20)
    return range
  })
  try {
    const stroke = (detail: number[]): boolean => fireEvent(svg, new CustomEvent('pdf-ink-selection', { bubbles: true, detail }))
    expect(stroke([4000, 1000, 1000, 1000])).toBe(true)
    fireEvent.click(screen.getByRole('button'))
    expect(onAsk.mock.calls).toEqual([['bcd', '  a\nb abcdef']])
    stroke([1000, 8000, 4000, 8000])
    expect(screen.queryByRole('button')).toBeNull()
  } finally {
    ranges.mockRestore()
  }
})
