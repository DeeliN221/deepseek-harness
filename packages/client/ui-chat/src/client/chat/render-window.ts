/** Chat starts with a bounded range. Each manual history request extends that range. */

export const CHAT_RENDER_WINDOW_NODES = 240

/** Half-open bounds into the complete loaded Chat order. */
export interface ChatRenderWindowBounds {
  readonly start: number
  readonly end: number
}

/** Stable edges of a reading range. Manual history can stay connected to the live tail. */
export interface ChatRenderWindowAnchor {
  readonly sessionId: string
  readonly firstKey: string
  readonly lastKey: string
  readonly history?: 'range' | 'tail'
}

/** Reading facts that decide whether a loaded history page committed. */
export interface HistoryProjection {
  readonly firstSeq: number | null
  readonly orderLength: number
}

/**
 * Whether a loaded history page committed into the Chat order.
 * The first durable row's anchor sequence can stay unchanged when that row predates
 * the page (session-scope rows or a page that does not start at the row), so the
 * order length is the reliable commit signal.
 * @param previous - projection before the commit was observed.
 * @param current - projection of the committed order.
 * @returns whether the committed order must re-anchor the render window.
 */
export function historyWindowTriggered(previous: HistoryProjection, current: HistoryProjection): boolean {
  return previous.firstSeq !== current.firstSeq || previous.orderLength !== current.orderLength
}

/**
 * Prepend a page to the mounted rows, filling the initial budget for short transcripts.
 * @param length - complete loaded order length.
 * @param current - previous edges in the new order.
 * @param limit - initial window size.
 * @returns the continuous range including both the page and the previous rows.
 */
export function historyRenderWindow(
  length: number, current: ChatRenderWindowBounds, limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds {
  const page = anchoredRenderWindow(length, current.start, limit, Math.floor(limit * 0.75))
  return { start: page.start, end: Math.max(page.end, current.end) }
}

/** Return the newest suffix that fits the transcript node budget. */
export function tailRenderWindow(length: number, limit = CHAT_RENDER_WINDOW_NODES): ChatRenderWindowBounds {
  const end = Math.max(0, length)
  const start = Math.max(0, end - Math.max(1, limit))
  return { start, end }
}

/** Return a bounded range with the selected index at the requested offset. */
export function anchoredRenderWindow(
  length: number,
  anchorIndex: number,
  limit = CHAT_RENDER_WINDOW_NODES,
  anchorOffset = Math.floor(limit / 2),
): ChatRenderWindowBounds {
  const size = Math.max(1, limit)
  const endOfOrder = Math.max(0, length)
  if (endOfOrder === 0) return { start: 0, end: 0 }
  const target = Math.min(endOfOrder - 1, Math.max(0, anchorIndex))
  const offset = Math.min(size - 1, Math.max(0, anchorOffset))
  const start = Math.min(Math.max(0, target - offset), Math.max(0, endOfOrder - size))
  return { start, end: Math.min(endOfOrder, start + size) }
}

/** Resolve a stable keyed window, falling back to the tail after replacement. */
export function resolveRenderWindow(
  order: readonly string[],
  sessionId: string,
  anchor: ChatRenderWindowAnchor | null,
  limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds {
  if (order.length <= limit) return tailRenderWindow(order.length, limit)
  if (anchor === null || anchor.sessionId !== sessionId) return tailRenderWindow(order.length, limit)
  const start = order.indexOf(anchor.firstKey)
  if (start >= 0 && anchor.history === 'tail') return { start, end: order.length }
  const last = order.indexOf(anchor.lastKey)
  if (start < 0 || last < start) return tailRenderWindow(order.length, limit)
  return { start, end: last + 1 }
}

/** Capture the keys at the current range edges for stable prepend and append behavior. */
export function renderWindowAnchor(
  order: readonly string[],
  sessionId: string,
  bounds: ChatRenderWindowBounds,
  history = false,
): ChatRenderWindowAnchor | null {
  const firstKey = order[bounds.start]
  const lastKey = order[bounds.end - 1]
  if (firstKey === undefined || lastKey === undefined) return null
  const anchor = { sessionId, firstKey, lastKey }
  return history ? { ...anchor, history: bounds.end === order.length ? 'tail' : 'range' } : anchor
}

/** Extend the range upward when older rows are already loaded. */
export function earlierRenderWindow(
  length: number,
  current: ChatRenderWindowBounds,
  limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds | null {
  if (current.start <= 0) return null
  return historyRenderWindow(length, current, limit)
}

/** Advance a navigation slice or extend previously requested history toward the tail. */
export function laterRenderWindow(
  length: number,
  current: ChatRenderWindowBounds,
  limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds | null {
  if (current.end >= length) return null
  const step = Math.max(1, Math.floor(limit / 4))
  if (current.end - current.start > limit) return { start: current.start, end: Math.min(length, current.end + step) }
  const nextStart = Math.min(current.start + step, Math.max(0, length - limit))
  if (nextStart <= current.start) return null
  return { start: nextStart, end: Math.min(length, nextStart + Math.max(1, limit)) }
}

/**
 * Whether a decoded anchor is its element list.
 * Array.isArray narrows to `any[]`, so this predicate keeps the elements
 * `unknown` for the index read below.
 * @param value - decoded anchor JSON of unknown shape.
 * @returns true when the anchor is a list of unvalidated elements.
 */
function isAnchorParts(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

/** Resolve a stored row or split-node anchor into the complete Chat order. */
export function savedAnchorIndex(order: readonly string[], anchorKey: string): number {
  const exact = order.indexOf(anchorKey)
  if (exact >= 0) return exact
  const encoded = anchorKey.startsWith('group:') ? anchorKey.slice('group:'.length) : anchorKey
  if (!encoded.startsWith('[')) return -1
  try {
    const parts = JSON.parse(encoded) as unknown
    if (!isAnchorParts(parts)) return -1
    const key = parts[0] === 'process' ? parts[1] : parts[0]
    return typeof key === 'string' ? order.indexOf(key) : -1
  } catch {
    return -1
  }
}
