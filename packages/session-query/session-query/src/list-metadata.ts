/** Session-list metadata projection definition registered by `SessionQueryEngine`. */

import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'
import type { SessionListMetadata } from './types.ts'

const sessionIdSchema = z.string().min(1).transform(SessionId)
const originalMetadataSchema = z.object({ blank: z.boolean(), lastPromptAt: z.number().nullable() })
const sessionListMetadataSchema = originalMetadataSchema.extend({
  relayFromSessionId: sessionIdSchema.exactOptional(),
  relayAt: z.number().exactOptional(),
}) satisfies z.ZodType<SessionListMetadata>

const stateSchema = z.object({
  metadata: sessionListMetadataSchema,
  sessionId: sessionIdSchema,
  inheritedEventCount: z.number().int().nonnegative(),
  legacyAcpParent: sessionIdSchema.exactOptional(),
  relayEvidence: z.enum(['explicit', 'legacy']).exactOptional(),
  ownAcpBinding: z.boolean(),
  startedOwnTurn: z.boolean(),
})

type State = z.infer<typeof stateSchema>

const relayRecordSchema = z.object({ sourceSessionId: sessionIdSchema })
const nativeHandoffIntro = '【会话续跑交接摘要】当前会话已切回原生模型。以下是来源 ACP 会话的交接信息。'
const nativeHandoffSource = /^- 来源会话：([A-Za-z0-9_-]+)；可见消息 \d+ 条 \/ \d+ 字符$/gmu
const acpBindingSchema = z.object({ execution: z.literal('acp') })
const acpConfirmationSchema = acpBindingSchema.extend({ provider: z.enum(['acp:agy', 'acp:copilot']) })
const nextStepInsertionSchema = z.object({ target: z.literal('next-step'), inserted: z.array(z.unknown()) })
const nativeHandoffMessageSchema = z.object({
  source: z.object({ kind: z.literal('handoff'), form: z.literal('digest') }),
  content: z.tuple([z.object({ type: z.literal('text'), text: z.string() })]).rest(z.unknown()),
})

/** Read the predecessor of a legacy ACP digest as soon as it is queued. */
function queuedNativeRelay(data: unknown): SessionId | undefined {
  const splice = nextStepInsertionSchema.safeParse(data)
  if (!splice.success) return undefined
  for (const message of splice.data.inserted) {
    const digest = nativeHandoffMessageSchema.safeParse(message)
    if (!digest.success) continue
    const [{ text }] = digest.data.content
    if (!text.startsWith(nativeHandoffIntro)) continue
    const source = [...text.matchAll(nativeHandoffSource)].at(-1)?.[1]
    if (source !== undefined) return SessionId(source)
  }
  return undefined
}

function applySessionListMetadata(state: State, event: SessionEvent): State {
  const blank = state.metadata.blank && event.type !== 'turn/start'
  const lastPromptAt = event.type === 'user/message' && event.data.source.kind === 'user'
    ? event.time
    : state.metadata.lastPromptAt
  let metadata = state.metadata
  if (blank !== metadata.blank || lastPromptAt !== metadata.lastPromptAt) metadata = { ...metadata, blank, lastPromptAt }
  const next = metadata === state.metadata ? state : { ...state, metadata }
  if (event.seq < state.inheritedEventCount || state.relayEvidence === 'explicit') return next

  const record = pluginRecordOf(event)
  if (record?.type === 'plugin:acp/relay' || record?.type === 'plugin:acp/session-bound') {
    const parsed = relayRecordSchema.safeParse(record.data)
    if (parsed.success && parsed.data.sourceSessionId !== state.sessionId) {
      return {
        ...next,
        relayEvidence: 'explicit',
        metadata: { ...metadata, relayFromSessionId: parsed.data.sourceSessionId, relayAt: event.time },
      }
    }
  }

  if (state.startedOwnTurn || state.relayEvidence === 'legacy') return next
  if (event.type === 'turn/start') return { ...next, startedOwnTurn: true }
  const { type, data }: { type: string; data: unknown } = event
  if (state.legacyAcpParent !== undefined && type === 'execution/bound' && acpBindingSchema.safeParse(data).success) {
    return { ...next, ownAcpBinding: true }
  }
  // A peer-copy mismatch could lose the plugin record. Recognize the ACP plugin's owned setup.
  let source: SessionId | undefined
  if (state.ownAcpBinding && type === 'execution/model-confirmed' && acpConfirmationSchema.safeParse(data).success) {
    source = state.legacyAcpParent
  } else if (type === 'agent/inbox/spliced') {
    source = queuedNativeRelay(data)
  }
  if (source === undefined || source === state.sessionId) return next
  return {
    ...next,
    relayEvidence: 'legacy',
    metadata: { ...metadata, relayFromSessionId: source, relayAt: event.time },
  }
}

/** Fold sidebar facts over the logical session log, including relay evidence owned by this Session. */
export const sessionListMetadataDefinition = {
  key: 'sessionListMetadata',
  stateSchema,
  init: (header, inheritedEventCount) => ({
    metadata: { blank: true, lastPromptAt: null },
    sessionId: header.id,
    inheritedEventCount,
    ...header.isSeeded && header.origin === undefined && header.parentSession !== undefined
      ? { legacyAcpParent: header.parentSession }
      : {},
    ownAcpBinding: false,
    startedOwnTurn: false,
  }),
  apply: applySessionListMetadata,
  wire: {
    viewSchema: sessionListMetadataSchema,
    view: state => state.metadata,
    previousViews: { 1: originalMetadataSchema },
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'sessionListMetadata', State>
