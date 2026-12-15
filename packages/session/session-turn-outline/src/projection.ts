/**
 * The `turnOutline` projection unit: a pure fold of `turn/start` boundaries,
 * first human prompts, and final assistant responses into the whole-log turn
 * outline the chat rail renders for turns outside a client's paged event
 * window.
 *
 * `turn/start` — not the prompt `user/message` — anchors each entry because
 * its seq is the load-through target for a jump: the loop logs `turn/start`
 * before the turn's prompt and steps, so a window paged back through that seq
 * contains the whole turn. Previews mirror the rail's loaded-turn previews
 * (space-joined text blocks, collapsed whitespace, an ellipsis when clipped)
 * with budgets sized to the rail card's clamps — one prompt line, up to three
 * response lines — so a turn shows the same words before and after its events
 * load. The response commits at `turn/end` from a draft of the newest
 * text-bearing assistant message; draft-only applies keep the `turns` array's
 * identity, so the identity-gated change feed pushes at most three times per
 * turn (boundary, prompt, response).
 *
 * @module @deepseek-ai/dsh-session-turn-outline/projection
 */

import { z } from 'zod'
import type { ZodType } from 'zod'
import { isAppendSurfaceEvent, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { TurnOutlineEntry, TurnOutlineState } from './types.ts'

/** Prompt budget: one rail-card line (13px over ~276px), ASCII worst case included. */
const PROMPT_PREVIEW_LIMIT = 50
/** Response budget: three rail-card lines (12px over ~276px). */
const RESPONSE_PREVIEW_LIMIT = 120

type MessageContent = SessionEvent<'user/message'>['data']['content']

/** Space-join text blocks, collapse whitespace, and cap at `limit` with a trailing ellipsis when clipped. */
function preview(content: MessageContent, limit: number): string {
  let text = ''
  let unread = false
  for (const block of content) {
    if (block.type !== 'text') continue
    if (text.length >= limit * 2) {
      unread = true
      break
    }
    // Per-block bound: the fold runs on every message event, so a single
    // multi-megabyte block must not be concatenated (and regex-normalized)
    // whole for a preview this short.
    const clipped = block.text.length > limit * 2
    const chunk = clipped ? block.text.slice(0, limit * 2) : block.text
    text += text === '' ? chunk : ` ${chunk}`
    if (clipped) {
      unread = true
      break
    }
  }
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length > limit - 1) return `${normalized.slice(0, limit - 1).trimEnd()}…`
  return unread ? `${normalized}…` : normalized
}

const FILE_LIMIT = 8
const PATH_LIMIT = 1024
const LINK_SCAN_LIMIT = 65_536

function localPath(path: string): boolean {
  return path.length <= PATH_LIMIT && /^(?:\/(?![\\/])|[A-Za-z]:[\\/]).+/.test(path)
    && !/[\\/]$|\p{Cc}/u.test(path)
}

const pathsSchema = z.array(z.string().refine(localPath)).min(1).max(FILE_LIMIT).refine(paths => new Set(paths).size === paths.length)

// The optional present plugin records successful calls, including nested calls.
const deliverySchema = z.object({ turn: z.number(), files: z.array(z.object({ path: z.string() })) })

function collectDelivery(state: TurnOutlineState, event: { type: string; data: unknown }): TurnOutlineState {
  if (event.type !== 'deliverables/presented' || state.presented?.length === FILE_LIMIT) return state
  const delivery = deliverySchema.safeParse(event.data)
  if (!delivery.success || delivery.data.turn !== state.turns.at(-1)?.turn) return state
  const paths = new Set(state.presented)
  for (const { path } of delivery.data.files) {
    if (localPath(path)) paths.add(path)
    if (paths.size === FILE_LIMIT) break
  }
  return paths.size === (state.presented?.length ?? 0) ? state : { ...state, presented: [...paths] }
}

/** Read inline destinations outside code, bounding input independently of the shorter response preview. */
function answerLinks(content: MessageContent): string[] {
  let text = ''
  for (const block of content) {
    if (block.type === 'tool-call') return []
    if (block.type === 'text' && text.length < LINK_SCAN_LIMIT) text += block.text.slice(0, LINK_SCAN_LIMIT - text.length)
  }
  if (!text.includes('](')) return []
  const paths = new Set<string>()
  let fence = ''
  let inline = ''
  for (const line of text.split(/\r?\n/)) {
    if (fence !== '') {
      if (line.trim().startsWith(fence) && /^ *(?:`+|~+)\s*$/.test(line)) fence = ''
      continue
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? ''
    if (fence !== '' || /^(?: {4}|\t)/.test(line)) continue
    for (const match of line.matchAll(/\\.|`+|\[[^\[\]\n]*\]\(\s*(?:<([^<>]+)>|([^()\s<>]+))\s*\)/g)) {
      if (match[0].startsWith('`')) {
        if (inline === '') inline = match[0]
        else if (inline === match[0]) inline = ''
        continue
      }
      if (inline !== '' || match[0].startsWith('\\')) continue
      const path = (match[1] ?? match[2] ?? '').replace(/#L\d+(?:-L?\d+)?$/, '')
      if (localPath(path)) paths.add(path)
      if (paths.size === FILE_LIMIT) return [...paths]
    }
  }
  return [...paths]
}

const turnOutlineEntriesSchema: ZodType<readonly TurnOutlineEntry[]> = z.array(z.object({
  turn: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative().transform(SessionSeq),
  prompt: z.string().max(PROMPT_PREVIEW_LIMIT),
  response: z.string().max(RESPONSE_PREVIEW_LIMIT),
  files: pathsSchema.exactOptional(),
}).strict()).superRefine((turns, context) => {
  let previous = -1
  for (const entry of turns) {
    if (entry.turn <= previous) {
      context.addIssue({ code: 'custom', message: 'turn outline entries must be strictly increasing by turn' })
      return
    }
    previous = entry.turn
  }
})

const turnOutlineStateSchema: ZodType<TurnOutlineState> = z.object({
  turns: turnOutlineEntriesSchema,
  draft: z.string().max(RESPONSE_PREVIEW_LIMIT),
  presented: pathsSchema.exactOptional(),
  linked: pathsSchema.exactOptional(),
}).strict()

const EMPTY_OUTLINE: TurnOutlineState = { turns: [], draft: '' }

/** The `turnOutline` unit registered on `ctx.sessionProjections` (exported for the unit spec). */
export const turnOutlineProjectionDefinition = {
  key: 'turnOutline',
  stateVersion: 3,
  stateSchema: turnOutlineStateSchema,
  init: () => EMPTY_OUTLINE,
  apply: (state, event) => {
    // Every uninteresting event returns the same reference (Object.is gates
    // the drive), and draft-only changes keep `turns` identity (the raw-view
    // identity gate then keeps the change feed quiet).
    switch (event.type) {
      case 'turn/start': {
        const last = state.turns.at(-1)
        // Order guard: a boundary that does not advance the turn number keeps
        // the outline sorted, and a retried turn's previews land on the
        // standing entry.
        if (last !== undefined && event.data.turn <= last.turn) return state
        return {
          turns: [...state.turns, { turn: event.data.turn, seq: event.seq, prompt: '', response: '' }],
          draft: '',
        }
      }
      case 'user/message': {
        // Only the newest turn can still be waiting for its opening human
        // prompt; later human messages in the same turn (steering) keep the
        // first preview.
        if (event.data.source.kind !== 'user') return state
        const last = state.turns.at(-1)
        if (last === undefined || last.prompt !== '') return state
        const prompt = preview(event.data.content, PROMPT_PREVIEW_LIMIT)
        if (prompt === '') return state
        return { ...state, turns: [...state.turns.slice(0, -1), { ...last, prompt }] }
      }
      case 'assistant/message': {
        if (!isAppendSurfaceEvent(event)) return state
        const draft = preview(event.data.message.content, RESPONSE_PREVIEW_LIMIT) || state.draft
        const linked = !event.data.interrupted && event.data.turn === state.turns.at(-1)?.turn
          ? answerLinks(event.data.message.content) : []
        if (draft === state.draft && linked.length === (state.linked?.length ?? 0)
          && linked.every((path, index) => path === state.linked?.[index])) return state
        const { linked: _previous, ...rest } = state
        return linked.length === 0 ? { ...rest, draft } : { ...rest, draft, linked }
      }
      case 'turn/end': {
        if (state.draft === '' && !state.presented && !state.linked) return state
        const last = state.turns.at(-1)
        const cleared = { turns: state.turns, draft: '' }
        if (last === undefined || last.turn !== event.data.turn) return cleared
        const linked = event.data.reason.kind === 'completed' ? state.linked : undefined
        const files = [...new Set([...(state.presented ?? []), ...(linked ?? [])])].slice(0, FILE_LIMIT)
        const response = state.draft || last.response
        if (last.response === response && files.length === (last.files?.length ?? 0)
          && files.every((path, index) => path === last.files?.[index])) return cleared
        const entry = { turn: last.turn, seq: last.seq, prompt: last.prompt, response }
        return { turns: [...state.turns.slice(0, -1), files.length ? { ...entry, files } : entry], draft: '' }
      }
      default:
        return collectDelivery(state, event)
    }
  },
  wire: {
    viewSchema: turnOutlineEntriesSchema,
    view: state => state.turns,
    summary: false,
  },
} satisfies ProjectionDefinition<'turnOutline', TurnOutlineState>
