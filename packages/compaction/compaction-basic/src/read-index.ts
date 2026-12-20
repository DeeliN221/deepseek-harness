/**
 * History of successful file reads in one compacted span.
 * @module @deepseek-ai/dsh-compaction-basic/read-index
 */
import { Buffer } from 'node:buffer'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

// The entire checkpoint addition, including its tags and quoted paths, has a fixed size limit.
const MAX_BYTES = 4096
const MAX_PATHS = 32
const OPEN = '\n\n<read-index>\nEarlier reads (possibly stale). Use the summary when sufficient. Check current contents before editing.\n'
const CLOSE = '</read-index>'
const UNSAFE_PATH_CHARS = /[<>&\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g

type ReadResult = Extract<SessionEvent, { type: 'tool/result' }>['data']
interface Range {
  start: number
  end: number
}

/**
 * List the latest distinct paths and merged line ranges in a summary's source span.
 * @param events - selected surface events in conversation order.
 * @returns one bounded text block, omitted when no verified read fits.
 */
export function buildReadIndex(events: readonly SessionEvent[]): ContentBlock | undefined {
  const calls = new Map<ToolCallId, number | null>()
  const results = new Set<ToolCallId>()
  for (const [position, event] of events.entries()) {
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type !== 'tool-call') continue
        calls.set(block.id, block.name === 'read' && !calls.has(block.id) ? position : null)
      }
    } else if (event.type === 'tool/result') {
      const id = event.data.message.toolCallId
      if (results.has(id)) calls.set(id, null)
      results.add(id)
    }
  }

  const byPath = new Map<string, Range[]>()
  for (const [position, event] of events.entries()) {
    if (event.type !== 'tool/result') continue
    const call = calls.get(event.data.message.toolCallId)
    if (call == null || call >= position) continue
    const read = readRange(event.data)
    if (read === undefined) continue
    const ranges = byPath.get(read.path) ?? []
    ranges.push(read.range)
    byPath.delete(read.path)
    byPath.set(read.path, ranges)
  }

  let text = OPEN
  let count = 0
  for (const [path, ranges] of [...byPath].reverse()) {
    const quoted = JSON.stringify(path).replace(UNSAFE_PATH_CHARS, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    const entry = `- ${quoted}: ${formatRanges(ranges)}\n`
    if (Buffer.byteLength(text + entry + CLOSE) > MAX_BYTES) continue
    text += entry
    if (++count === MAX_PATHS) break
  }
  return count === 0 ? undefined : { type: 'text', text: text + CLOSE }
}

/** Accept only contiguous read metadata whose path the result already exposed to the model. */
function readRange({ message, meta, error }: ReadResult): { path: string; range: Range } | undefined {
  if (message.isError || error !== undefined || !isRecord(meta)) return undefined
  const { path, offset, lines, totalLines } = meta
  if (typeof path !== 'string' || !path || path.length > 512) return undefined
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1) return undefined
  if (!Array.isArray(lines) || lines.length === 0) return undefined
  const end = offset + lines.length - 1
  if (typeof totalLines !== 'number' || !Number.isSafeInteger(totalLines) || totalLines < end) return undefined
  const first = message.content[0]
  const prefix = `<path>${path}</path>\n<type>file</type>\n<content>\n`
  if (first?.type !== 'text' || !first.text.startsWith(prefix) || !first.text.endsWith('\n</content>')) return undefined
  // A shortened result can retain the original metadata and both ends of the envelope.
  let cursor = prefix.length
  for (const [i, line] of lines.entries()) {
    if (!isRecord(line) || line.number !== offset + i || typeof line.text !== 'string') return undefined
    const rendered = `${line.number}: ${line.text}\n`
    if (!first.text.startsWith(rendered, cursor)) return undefined
    cursor += rendered.length
  }
  return { path, range: { start: offset, end } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Overlapping and adjacent reads share one range. Preserve gaps. */
function formatRanges(ranges: Range[]): string {
  const merged: Range[] = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last === undefined || range.start > last.end + 1) merged.push(range)
    else last.end = Math.max(last.end, range.end)
  }
  return merged.map(({ start, end }) => start === end ? `${start}` : `${start}-${end}`).join(', ')
}
