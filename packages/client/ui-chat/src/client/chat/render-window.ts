/** Bounded projection of the loaded Chat order into the transcript renderer. */

export const CHAT_RENDER_WINDOW_NODES = 240

/** Half-open bounds into the complete loaded Chat order. */
export interface ChatRenderWindowBounds {
  readonly start: number
  readonly end: number
}

/** Stable keys retained while a reader is away from the tail. */
export interface ChatRenderWindowAnchor {
  readonly sessionId: string
  readonly firstKey: string
  readonly lastKey: string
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
 * @returns whether the committed order must re-anchor the bounded render window.
 */
export function historyWindowTriggered(previous: HistoryProjection, current: HistoryProjection): boolean {
  return previous.firstSeq !== current.firstSeq || previous.orderLength !== current.orderLength
}

/**
 * Re-anchor the bounded window after a history prepend so the rows that arrived
 * above the retained head are mounted where the reader asked for them.
 * The reader's own click is what loads history, so the page must appear above the
 * row they clicked from: the window starts as many rows above the head as were
 * inserted, and the reader's row keeps its screen position through the measured
 * one-shot prepend correction. Dropping the offset (starting at the head) would
 * silently unmount the page the click just loaded.
 * @param length - complete loaded order length.
 * @param anchorIndex - index of the retained head row in the committed order.
 * @param keepAbove - rows to keep mounted above the retained head.
 * @param limit - node budget of the window.
 * @returns the window bounds.
 */
export function historyRenderWindow(
  length: number, anchorIndex: number, keepAbove = 0, limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds {
  return anchoredRenderWindow(length, anchorIndex, limit, Math.max(0, keepAbove))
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
  const last = order.indexOf(anchor.lastKey)
  if (start < 0 || last < start) return tailRenderWindow(order.length, limit)
  const end = Math.min(last + 1, start + Math.max(1, limit), order.length)
  return end > start ? { start, end } : tailRenderWindow(order.length, limit)
}

/** Capture the keys at the current range edges for stable prepend and append behavior. */
export function renderWindowAnchor(
  order: readonly string[],
  sessionId: string,
  bounds: ChatRenderWindowBounds,
): ChatRenderWindowAnchor | null {
  const firstKey = order[bounds.start]
  const lastKey = order[bounds.end - 1]
  return firstKey === undefined || lastKey === undefined ? null : { sessionId, firstKey, lastKey }
}

/** Move the window toward older loaded rows while retaining its previous head as an anchor. */
export function earlierRenderWindow(
  length: number,
  current: ChatRenderWindowBounds,
  limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds | null {
  if (current.start <= 0) return null
  return anchoredRenderWindow(length, current.start, limit, Math.floor(limit * 0.75))
}

/** Move a bounded local slice toward newer rows without declaring the global tail followed. */
export function laterRenderWindow(
  length: number,
  current: ChatRenderWindowBounds,
  limit = CHAT_RENDER_WINDOW_NODES,
): ChatRenderWindowBounds | null {
  if (current.end >= length) return null
  const nextStart = Math.min(current.start + Math.max(1, Math.floor(limit / 4)), Math.max(0, length - limit))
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
