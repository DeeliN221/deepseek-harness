/** Quote a preview selection or the text crossed by a completed PDF stroke. */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconQuestionOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './SelectionAsk.module.css'

type Quote = { anchor: Node; offset: number; text: string; left: number; top: number }

// Walk only the loaded text around the actual hit, including repeated excerpts.
function surroundingText(root: HTMLElement | null, { anchor, offset }: Quote): string {
  if (!root?.contains(anchor)) return ''
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const origin = anchor.nodeType === Node.TEXT_NODE ? anchor : anchor.childNodes[offset] ?? anchor
  walker.currentNode = origin
  const text = origin.nodeType === Node.TEXT_NODE ? origin.textContent ?? '' : ''
  const split = origin === anchor ? offset : 0
  let before = text.slice(Math.max(0, split - 6000), split)
  let after = text.slice(split, split + 6000)
  while (before.length < 6000) {
    const node = walker.previousNode()
    if (!node) break
    before = `${node.textContent?.slice(-6000)} ${before}`
  }
  walker.currentNode = origin
  while (after.length < 6000) {
    const node = walker.nextNode()
    if (!node) break
    after += ` ${node.textContent?.slice(0, 6000)}`
  }
  return before.slice(-6000) + after.slice(0, 6000)
}

function keepSelection(event: ReactPointerEvent): void {
  event.preventDefault()
}

function strokeText(svg: SVGSVGElement, points: number[]): { anchor: Node; offset: number; text: string; rect: DOMRect } | undefined {
  const layer = svg.parentElement?.querySelector('[data-pdf-text]')
  const [x, y, endX, endY] = points
  if (!layer || x === undefined || y === undefined || endX === undefined || endY === undefined) return
  const page = svg.getBoundingClientRect()
  const x1 = page.left + x * page.width / 10000
  const x2 = page.left + endX * page.width / 10000
  const y1 = page.top + y * page.height / 10000
  const y2 = page.top + endY * page.height / 10000
  if (x1 === x2 && y1 === y2) return
  // Clip the segment to the glyph's horizontal extent before comparing heights.
  function crosses(box: DOMRect): boolean {
    if (!box.width || !box.height || box.right <= Math.min(x1, x2) || box.left >= Math.max(x1, x2)) return false
    const slope = x1 === x2 ? 0 : (y2 - y1) / (x2 - x1)
    const start = x1 === x2 ? y1 : y1 + (Math.max(box.left, Math.min(x1, x2)) - x1) * slope
    const end = x1 === x2 ? y2 : y1 + (Math.min(box.right, Math.max(x1, x2)) - x1) * slope
    // A reader may underline just below the baseline.
    return Math.max(start, end) >= box.top && Math.min(start, end) <= box.bottom + box.height * 0.2
  }
  const range = document.createRange()
  const nodes = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
  let text = ''
  let first: { anchor: Node; offset: number } | undefined
  let last: DOMRect | undefined
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    range.selectNodeContents(node)
    if (!crosses(range.getBoundingClientRect())) continue
    let offset = 0
    for (const char of node.textContent ?? '') {
      range.setStart(node, offset)
      offset += char.length
      range.setEnd(node, offset)
      const box = range.getBoundingClientRect()
      if (!crosses(box)) continue
      if (last && Math.abs(last.top - box.top) > box.height / 2) text += '\n'
      first ??= { anchor: node, offset: range.startOffset }
      text += char
      last = box
    }
  }
  if (first && last && text.trim()) return { ...first, text, rect: last }
}

function position(root: HTMLElement, rect: DOMRect, text: string, touch: boolean): Omit<Quote, 'anchor' | 'offset'> {
  const bounds = root.getBoundingClientRect()
  const viewport = window.visualViewport
  const x = viewport?.offsetLeft ?? 0
  const y = viewport?.offsetTop ?? 0
  const left = Math.max(x, bounds.left) + 8
  const top = Math.max(y, bounds.top) + 8
  const right = Math.min(x + (viewport?.width ?? window.innerWidth), bounds.right) - 52
  const bottom = Math.min(y + (viewport?.height ?? window.innerHeight), bounds.bottom) - 52
  // Native touch menus sit beside the selection. Keep the action at the farther edge.
  const above = touch ? rect.top - top > bottom - rect.bottom : rect.bottom + 8 > bottom
  const anchor = above ? rect.top - 52 : rect.bottom + 8
  const edge = above ? top : bottom
  return {
    text,
    left: Math.max(left, Math.min(right, touch ? right : rect.right)),
    top: Math.max(top, Math.min(bottom, touch ? edge : anchor)),
  }
}

/**
 * @param props - Preview body, localized action label and recipient of the selected text.
 * @returns A floating action while the preview owns a nonempty selection.
 */
export function SelectionAsk({ container, label, onAsk }: {
  container: RefObject<HTMLElement | null>
  label: string
  onAsk: (text: string, nearby: string) => void
}): ReactNode {
  const [quote, show] = useState<Quote>()
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    let touch = false
    const dismiss = (): void => { show(undefined) }
    function select(): void {
      const root = container.current
      const selection = document.getSelection()
      if (!root || !selection?.rangeCount || selection.isCollapsed || !root.contains(selection.anchorNode)
        || !root.contains(selection.focusNode)) {
        dismiss()
        return
      }
      const text = selection.toString()
      const range = selection.getRangeAt(0)
      if (text.trim()) show({ ...position(root, range.getBoundingClientRect(), text, touch),
        anchor: range.startContainer, offset: range.startOffset })
      else dismiss()
    }
    function ink(event: Event): void {
      const root = container.current
      if (!root || !(event.target instanceof SVGSVGElement) || !root.contains(event.target)
        || !(event instanceof CustomEvent)) return
      const points: unknown = event.detail
      if (!Array.isArray(points) || !points.every(point => typeof point === 'number')) return
      const hit = strokeText(event.target, points)
      if (hit) show({ ...position(root, hit.rect, hit.text, touch), anchor: hit.anchor, offset: hit.offset })
      else dismiss()
    }
    function down(event: PointerEvent): void {
      if (event.target instanceof Node && button.current?.contains(event.target)) return
      touch = event.pointerType === 'touch'
      dismiss()
    }
    function escape(event: KeyboardEvent): void {
      if (event.key === 'Escape') dismiss()
    }
    const events = new AbortController()
    const { signal } = events
    document.addEventListener('selectionchange', select, { signal })
    document.addEventListener('pdf-ink-selection', ink, { signal })
    document.addEventListener('pointerdown', down, { signal, capture: true })
    document.addEventListener('keydown', escape, { signal })
    document.addEventListener('scroll', dismiss, { signal, capture: true })
    window.addEventListener('resize', dismiss, { signal })
    window.visualViewport?.addEventListener('resize', dismiss, { signal })
    window.visualViewport?.addEventListener('scroll', dismiss, { signal })
    return () => { events.abort() }
  }, [container])
  const ask = useCallback(() => {
    if (!quote) return
    show(undefined)
    onAsk(quote.text, surroundingText(container.current, quote))
  }, [container, quote, onAsk])
  if (!quote) return null
  return createPortal(<Tooltip label={label} side="left" portal>
    <Button ref={button} className={css.ask} variant="primary" aria-label={label} icon={<IconQuestionOutlineRegular />}
      style={{ left: quote.left, top: quote.top }} onPointerDown={keepSelection} onClick={ask} />
  </Tooltip>, document.body)
}
