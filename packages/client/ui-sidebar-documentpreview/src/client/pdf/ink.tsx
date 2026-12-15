/** Browser-local PDF marks in page-relative coordinates. */
import { useCallback, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Button, IconCursorOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './PdfBody.module.css'

const tools = ['read', 'pen', 'line', 'highlight', 'ellipse'] as const
type Tool = typeof tools[number]
const paths = {
  pen: 'M2 14l1-3.5 8.5-8.4a1.7 1.7 0 0 1 2.4 2.4L5.5 13zM10 3.6 12.4 6',
  line: 'M2.5 13.5l11-11',
  highlight: 'M4 8l6.5-6.5 4 4L8 12 4 8ZM5 9l-2 2 2 2 2-2M1.5 14.5h8',
  ellipse: 'M14.5 8a6.5 5 0 1 1-13 0 6.5 5 0 1 1 13 0Z',
  undo: 'M5.5 2.5 2 6l3.5 3.5M2 6h8a3.5 3.5 0 0 1 0 7H7',
  redo: 'M10.5 2.5 14 6l-3.5 3.5M14 6H6a3.5 3.5 0 0 0 0 7h3',
}

function inkIcon(action: Tool | 'undo' | 'redo'): ReactNode {
  if (action === 'read') return <IconCursorOutlineRegular />
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path vectorEffect="non-scaling-stroke" d={paths[action]} />
  </svg>
}

type Mark = { page: number; tool: Exclude<Tool, 'read'>; points: number[] }
type History = { marks: Mark[]; redo: Mark[]; saved: string | null; temporary: boolean }

/**
 * Identify one resource revision without retaining its address.
 * @param data - complete PDF bytes.
 * @param address - preview resource.
 * @returns a version-specific key, or an empty string for memory-only mode.
 */
export async function inkKey(data: Uint8Array<ArrayBuffer>, address: string): Promise<string> {
  try {
    const hash = await crypto.subtle.digest('SHA-256', data)
    const key = new TextEncoder().encode(JSON.stringify([address, Array.from(new Uint8Array(hash))]))
    return `dsh.pdf.ink.v1.${Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', key))).join('.')}`
  } catch {
    return ''
  }
}

function isMark(value: unknown): value is Mark {
  if (!value || typeof value !== 'object' || !('page' in value) || !('tool' in value) || !('points' in value)) return false
  const { page, tool, points } = value
  return typeof page === 'number' && Number.isSafeInteger(page) && page > 0 && tools.some(t => t !== 'read' && t === tool)
    && Array.isArray(points) && points.length >= 4 && points.length % 2 === 0
    && points.every((n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10000)
}

function restore(id: string): History {
  const empty = { marks: [], redo: [], saved: null, temporary: true }
  if (!id) return empty
  try {
    const saved = localStorage.getItem(id)
    const marks: unknown = JSON.parse(saved ?? '[]')
    if (Array.isArray(marks) && marks.every(isMark)) {
      return { marks, redo: [], saved, temporary: false }
    }
  } catch {
    return empty
  }
  return empty
}

/**
 * Own the undo history across pages of one document.
 * @param props - file identity, labels and zoomable pages.
 * @returns document controls and annotated pages.
 */
export function AnnotatedPdf({ id, t, children }: PropsLocale<'sidebarPdf'> & {
  id: string
  children: (page: (n: number) => ReactNode) => ReactNode
}): ReactNode {
  const [tool, select] = useState<Tool>('read')
  const [history, setHistory] = useState(() => restore(id))
  const { marks, redo, saved, temporary } = history
  const update = useCallback((next: Mark[], future: Mark[]): void => {
    const pending = { marks: next, redo: future, saved, temporary: true }
    try {
      if (temporary || localStorage.getItem(id) !== saved) {
        setHistory(pending)
        return
      }
      const value = next.length ? JSON.stringify(next) : null
      if (value === null) localStorage.removeItem(id)
      else localStorage.setItem(id, value)
      setHistory({ ...pending, saved: value, temporary: false })
    } catch {
      setHistory(pending)
    }
  }, [id, temporary, saved])
  const last = marks.at(-1)
  const undone = redo.at(-1)
  const undo = useCallback(() => { if (last) update(marks.slice(0, -1), [...redo, last]) }, [last, marks, redo, update])
  const redoStroke = useCallback(() => { if (undone) update([...marks, undone], redo.slice(0, -1)) }, [undone, marks, redo, update])
  const commit = useCallback((mark: Mark) => { update([...marks, mark], []) }, [marks, update])
  const choose = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const item = tools.find(value => value === event.currentTarget.value)
    if (item) select(item)
  }, [])
  const byPage = Map.groupBy(marks, mark => mark.page)
  return <div className={css.reader}>
    <div role="group" aria-label={t('annotations')} className={css.tools}>
      {tools.map(item => <Tooltip key={item} label={t(item)} side="bottom" portal>
        <Button size="sm" variant={tool === item ? 'primary' : 'ghost'} aria-label={t(item)}
          aria-pressed={tool === item} value={item} onClick={choose} icon={inkIcon(item)} />
      </Tooltip>)}
      <Tooltip label={t('undo')} side="bottom" portal>
        <Button size="sm" disabled={!last} aria-label={t('undo')} onClick={undo} icon={inkIcon('undo')} />
      </Tooltip>
      <Tooltip label={t('redo')} side="bottom" portal>
        <Button size="sm" disabled={!undone} aria-label={t('redo')} onClick={redoStroke} icon={inkIcon('redo')} />
      </Tooltip>
    </div>
    {(tool !== 'read' || (temporary && last)) && <div className={css.hint} role={temporary ? 'alert' : 'status'}>
      {t(temporary ? 'temporary' : 'local')}
    </div>}
    <div className={css.viewport}>{children(page => <Ink key={tool} page={page} tool={tool}
      marks={byPage.get(page) ?? []} commit={commit} />)}</div>
  </div>
}

function stroke(mark: Mark, key: number): ReactNode {
  if (mark.tool === 'ellipse') {
    const [x, y, endX, endY] = mark.points
    if (endX === undefined || endY === undefined || x === undefined || y === undefined) return null
    return <ellipse key={key} className={css.pen} cx={(x + endX) / 2} cy={(y + endY) / 2}
      rx={Math.abs(endX - x) / 2} ry={Math.abs(endY - y) / 2} />
  }
  return <polyline key={key} points={mark.points.join(' ')} className={mark.tool === 'highlight' ? css.highlight : css.pen} />
}

type Input = PointerEvent<SVGSVGElement>
function Ink({ page, tool, marks, commit }: { page: number; tool: Tool; marks: Mark[]; commit: (m: Mark) => void }): ReactNode {
  const active = useRef<{ pointer: number; mark: Mark }>(undefined)
  const [draft, preview] = useState<Mark>()
  function draw(event: Input): void {
    const current = active.current
    if (!current || current.pointer !== event.pointerId) return
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect()
    const coordinate = (ratio: number): number => Math.round(Math.min(1, Math.max(0, ratio)) * 10000)
    if (!width || !height) return
    const { mark } = current
    const start = tool === 'pen' ? mark.points : mark.points.slice(0, 2)
    const native: Partial<globalThis.PointerEvent> = event.nativeEvent
    const samples = native.getCoalescedEvents?.()
    const events = tool === 'pen' && samples?.length ? samples : [event]
    const points = events.flatMap(p => [coordinate((p.clientX - left) / width), coordinate((p.clientY - top) / height)])
    current.mark = { ...mark, points: [...start, ...points] }
    preview(current.mark)
  }
  function cancel(event: Input): void {
    if (active.current?.pointer === event.pointerId) {
      active.current = undefined
      preview(undefined)
    }
  }
  return <svg aria-hidden="true" viewBox="0 0 10000 10000" preserveAspectRatio="none" className={css.ink}
    data-drawing={tool !== 'read'} onPointerDown={(event) => {
      if (tool === 'read' || active.current || event.button !== 0 || !event.isPrimary) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      active.current = { pointer: event.pointerId, mark: { page, tool, points: [] } }
      draw(event)
    }} onPointerMove={draw} onPointerCancel={cancel} onLostPointerCapture={cancel} onPointerUp={(event) => {
      if (active.current?.pointer !== event.pointerId) return
      draw(event)
      const { mark } = active.current
      if (mark.points.length >= 4) {
        commit(mark)
        if (mark.tool === 'line' || mark.tool === 'highlight') {
          event.currentTarget.dispatchEvent(new CustomEvent('pdf-ink-selection', { bubbles: true, detail: mark.points }))
        }
      }
      cancel(event)
    }}>
    {marks.map(stroke)}{draft && stroke(draft, marks.length)}
  </svg>
}
