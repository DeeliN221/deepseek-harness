/**
 * Durable `job/callback` session event declaration and host-only pure
 * projection tracking background-job completion notice lifecycles without
 * scanning Session history.
 * @module @deepseek-ai/dsh-tool-jobs/callback-projection
 */

import { z } from 'zod'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { MessageId, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { PublicJobSnapshot } from './render.ts'

/** Delivery lane requested or executed for a completion notice. */
export type JobCallbackDeliveryMode = 'followup' | 'inject'

/** Why a pending completion notice was withdrawn without delivery. */
export type JobCallbackCancelReason = 'collected' | 'removed' | 'inbox-canceled' | 'aborted'

/** Whole post-state payload recorded for one `job/callback` session event. */
export type JobCallbackEventData =
  | {
    readonly jobId: JobId
    readonly owner: SessionId
    readonly status: 'pending'
    readonly message: UserMessage
    readonly deliveryMode: JobCallbackDeliveryMode
    readonly inline: boolean
    readonly held?: string
    readonly job?: PublicJobSnapshot
    readonly outputLimitBytes?: number
    /** Structured facts when the held read dropped bytes, marker or not. */
    readonly truncation?: JobCallbackTruncation
    readonly createdAt: number
  }
  | {
    readonly jobId: JobId
    readonly owner: SessionId
    readonly status: 'canceled'
    readonly messageId: MessageId
    readonly reason: JobCallbackCancelReason
    readonly canceledAt: number
  }

/**
 * Structured truncation accounting persisted beside a bounded payload: the
 * bytes the producer reported, the bytes this record kept, and the difference.
 * A payload too small for a readable marker still records the fact here.
 */
export interface JobCallbackTruncation {
  /** UTF-8 bytes this read handed to the ceiling, before it was bounded. */
  readonly originalBytes: number
  /** UTF-8 bytes retained in the persisted payload. */
  readonly keptBytes: number
  /** UTF-8 bytes omitted from the payload this read bounded. */
  readonly omittedBytes: number
  /**
   * Cumulative bytes the producer appended, when the ring had already dropped
   * bytes this read never saw. It can exceed `originalBytes` because it counts
   * bytes this read did not receive, so it is reported separately rather than
   * folded into the bounded payload's own total.
   */
  readonly producedBytes?: number | undefined
}

/** Confirmation recorded only after the notice was enqueued or consumed and the session flushed. */
export interface JobCallbackDeliveredData {
  readonly jobId: JobId
  readonly owner: SessionId
  readonly messageId: MessageId
  readonly deliveryMode: JobCallbackDeliveryMode
  /** Output still owed to `job_output`; omitted once collected. An inline notice's copy is spent once that notice is logged. */
  readonly held?: string
  readonly deliveredAt: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Whole post-state for one background-job completion callback lifecycle.
     * Required on read because recovery deduplication relies on pending,
     * delivered, and canceled transitions.
     * @param data - complete callback state for `jobId` after the transition.
     */
    'job/callback': JobCallbackEventData
    /**
     * Required on read: the only real confirmation of a completion notice.
     * @param data - delivery confirmation for `jobId`.
     */
    'job/callback-delivered': JobCallbackDeliveredData
    /** Required collection intent; retained until the associated successful tool result. */
    'job/callback-collection': {
      readonly jobId: JobId
      readonly owner: SessionId
      readonly messageId: MessageId
      readonly callId: ToolCallId
      readonly text: string
      readonly job: PublicJobSnapshot
      /** Structured facts when this record dropped bytes, marker or not. */
      readonly truncation?: JobCallbackTruncation
    }
    /** Durable reservation for an automatic callback wake. */
    'job/callback-wake': { readonly jobId: JobId; readonly owner: SessionId; readonly messageId: MessageId }
  }
}

const jobIdSchema = z.custom<JobId>(val => typeof val === 'string' && val.length > 0)
const sessionIdSchema = z.custom<SessionId>(val => typeof val === 'string' && val.length > 0)
const messageIdSchema = z.custom<MessageId>(val => typeof val === 'string' && val.length > 0)
const userMessageSchema = z.custom<UserMessage>(
  val => typeof val === 'object' && val !== null && 'id' in val && 'role' in val,
)

const jobCallbackEntrySchema = z.object({
  jobId: jobIdSchema,
  owner: sessionIdSchema,
  status: z.enum(['pending', 'delivered', 'canceled']),
  messageId: messageIdSchema,
  deliveryMode: z.enum(['followup', 'inject']),
  message: userMessageSchema.optional(),
  inline: z.boolean().optional(),
  held: z.string().optional(),
  job: z.object({
    id: z.string(), kind: z.string(), label: z.string(),
    status: z.enum(['running', 'stopping', 'completed', 'killed', 'failed']),
    detail: z.string().optional(), startedAt: z.number(), finishedAt: z.number().optional(),
    executionTimeout: z.object({ timeoutMs: z.number().positive(), stopConfirmed: z.boolean() }).optional(),
  }).optional(),
  outputLimitBytes: z.number().optional(),
  truncation: z.object({
    originalBytes: z.number().int().nonnegative(),
    keptBytes: z.number().int().nonnegative(),
    omittedBytes: z.number().int().nonnegative(),
    producedBytes: z.number().int().nonnegative().optional(),
  }).optional(),
  collection: z.object({
    callId: z.custom<ToolCallId>(val => typeof val === 'string' && val.length > 0),
    text: z.string(),
    job: z.object({
      id: z.string(), kind: z.string(), label: z.string(),
      status: z.enum(['running', 'stopping', 'completed', 'killed', 'failed']),
      detail: z.string().optional(), startedAt: z.number(), finishedAt: z.number().optional(),
      executionTimeout: z.object({ timeoutMs: z.number().positive(), stopConfirmed: z.boolean() }).optional(),
    }),
    truncation: z.object({
      originalBytes: z.number().int().nonnegative(),
      keptBytes: z.number().int().nonnegative(),
      omittedBytes: z.number().int().nonnegative(),
      producedBytes: z.number().int().nonnegative().optional(),
    }).optional(),
  }).optional(),
  consumed: z.boolean(),
  inboxRemovedCanceled: z.boolean(),
  reason: z.enum(['collected', 'removed', 'inbox-canceled', 'aborted']).optional(),
  createdAt: z.number().optional(),
  deliveredAt: z.number().optional(),
  canceledAt: z.number().optional(),
}).readonly()

const jobCallbackProjectionSchema = z.object({
  inbox: z.object({
    'next-turn': z.array(messageIdSchema).readonly(),
    'next-step': z.array(messageIdSchema).readonly(),
  }).readonly(),
  callbacks: z.record(z.string(), jobCallbackEntrySchema).readonly(),
  owner: sessionIdSchema,
  wakeCount: z.number().int().nonnegative(),
  humanInboxIds: z.array(messageIdSchema).readonly(),
  foreignCallbackIds: z.array(messageIdSchema).readonly(),
  preparationFailures: z.array(jobIdSchema).readonly(),
}).readonly()

/** Projected state for one background job's completion callback. */
export type JobCallbackEntry = z.infer<typeof jobCallbackEntrySchema>

/** Host-only pure projection state for `tool-jobs` callbacks. */
export type JobCallbackProjectionState = z.infer<typeof jobCallbackProjectionSchema>

/** Exhaustive recovery classification derived strictly from projected state. */
export type CallbackRecoveryKind =
  | 'absent'
  | 'intent-only'
  | 'enqueued-unconfirmed'
  | 'consumed-unconfirmed'
  | 'inbox-canceled'
  | 'canceled'
  | 'confirmed'

/**
 * Check whether `messageId` is currently pending in `target`.
 * @param state - current callback projection state.
 * @param messageId - message identity to check.
 * @param target - inbox lane to inspect.
 * @returns true when `messageId` is queued in `target`.
 */
export function isMessageInTarget(
  state: JobCallbackProjectionState,
  messageId: MessageId,
  target: 'next-turn' | 'next-step',
): boolean {
  return state.inbox[target].includes(messageId)
}

/**
 * Check whether `messageId` is currently pending in either inbox lane.
 * @param state - current callback projection state.
 * @param messageId - message identity to check.
 * @returns true when `messageId` sits in `next-turn` or `next-step`.
 */
export function isMessageInInbox(
  state: JobCallbackProjectionState,
  messageId: MessageId,
): boolean {
  return isMessageInTarget(state, messageId, 'next-turn') || isMessageInTarget(state, messageId, 'next-step')
}

/**
 * Classify one callback record from durable projection facts alone.
 * @param state - current callback projection state.
 * @param jobId - background job identifier.
 * @returns exact recovery classification for `jobId`.
 */
export function classifyJobCallback(
  state: JobCallbackProjectionState,
  jobId: JobId,
): CallbackRecoveryKind {
  const entry = state.callbacks[jobId]
  if (entry === undefined) return 'absent'
  if (entry.status === 'delivered') return 'confirmed'
  if (entry.status === 'canceled') return 'canceled'
  if (entry.consumed) return 'consumed-unconfirmed'
  if (isMessageInInbox(state, entry.messageId)) return 'enqueued-unconfirmed'
  if (entry.inboxRemovedCanceled) return 'inbox-canceled'
  return 'intent-only'
}

function emptyState(owner: SessionId): JobCallbackProjectionState {
  return {
    owner,
    inbox: {
      'next-turn': [],
      'next-step': [],
    },
    callbacks: {},
    wakeCount: 0,
    humanInboxIds: [],
    foreignCallbackIds: [],
    preparationFailures: [],
  }
}

function applyJobCallbackEvent(
  state: JobCallbackProjectionState,
  data: JobCallbackEventData,
): JobCallbackProjectionState {
  if (data.owner !== state.owner) {
    if (data.status !== 'pending' || state.foreignCallbackIds.includes(data.message.id)) return state
    return { ...state, foreignCallbackIds: [...state.foreignCallbackIds, data.message.id] }
  }
  const prev = state.callbacks[data.jobId]
  let nextEntry: JobCallbackEntry
  switch (data.status) {
    case 'pending': {
      const sameId = prev?.messageId === data.message.id
      nextEntry = {
        jobId: data.jobId,
        owner: data.owner,
        status: 'pending',
        messageId: data.message.id,
        deliveryMode: data.deliveryMode,
        message: data.message,
        inline: data.inline,
        ...(data.held === undefined ? {} : { held: data.held }),
        ...(data.job === undefined ? {} : { job: data.job }),
        ...(data.outputLimitBytes === undefined ? {} : { outputLimitBytes: data.outputLimitBytes }),
        ...(data.truncation === undefined ? {} : { truncation: data.truncation }),
        consumed: sameId ? prev.consumed : false,
        inboxRemovedCanceled: isMessageInInbox(state, data.message.id)
          ? false
          : (sameId ? prev.inboxRemovedCanceled : false),
        createdAt: data.createdAt,
      }
      break
    }
    case 'canceled': {
      const sameId = prev?.messageId === data.messageId
      nextEntry = {
        jobId: data.jobId,
        owner: data.owner,
        status: 'canceled',
        messageId: data.messageId,
        deliveryMode: prev?.deliveryMode ?? 'inject',
        consumed: sameId ? prev.consumed : false,
        inboxRemovedCanceled: data.reason === 'inbox-canceled',
        reason: data.reason,
        canceledAt: data.canceledAt,
      }
      break
    }
  }
  return {
    ...state,
    inbox: state.inbox,
    callbacks: {
      ...state.callbacks,
      [data.jobId]: nextEntry,
    },
  }
}

function applyJobCallbackDelivered(
  state: JobCallbackProjectionState,
  data: JobCallbackDeliveredData,
): JobCallbackProjectionState {
  if (data.owner !== state.owner) return state
  const prev = state.callbacks[data.jobId]
  if (prev?.status === 'canceled' && prev.messageId === data.messageId) return state
  const sameId = prev?.messageId === data.messageId
  const entry: JobCallbackEntry = {
    jobId: data.jobId,
    owner: data.owner,
    status: 'delivered',
    messageId: data.messageId,
    deliveryMode: data.deliveryMode,
    ...(prev?.inline === undefined ? {} : { inline: prev.inline }),
    ...(data.held === undefined ? {} : { held: data.held }),
    ...(prev?.job === undefined ? {} : { job: prev.job }),
    ...(prev?.outputLimitBytes === undefined ? {} : { outputLimitBytes: prev.outputLimitBytes }),
    consumed: sameId ? prev.consumed : false,
    inboxRemovedCanceled: false,
    deliveredAt: data.deliveredAt,
  }
  return { ...state, inbox: state.inbox, callbacks: { ...state.callbacks, [data.jobId]: entry } }
}

function applyInboxSpliceEvent(
  state: JobCallbackProjectionState,
  event: Extract<SessionEvent, { type: 'agent/inbox/spliced' }>,
): JobCallbackProjectionState {
  const splice = event.data
  const prevTarget = state.inbox[splice.target]
  const removedCount = splice.removedCount ?? 0
  if (
    !Number.isSafeInteger(splice.start)
    || splice.start < 0
    || splice.start > prevTarget.length
    || !Number.isSafeInteger(removedCount)
    || removedCount < 0
    || splice.start + removedCount > prevTarget.length
  ) {
    throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`)
  }
  const removedIds = prevTarget.slice(splice.start, splice.start + removedCount)
  const insertedIds = splice.inserted.map(message => message.id)
  const nextTarget = prevTarget.toSpliced(splice.start, removedCount, ...insertedIds)
  const nextInbox = splice.target === 'next-turn'
    ? { 'next-turn': nextTarget, 'next-step': state.inbox['next-step'] }
    : { 'next-turn': state.inbox['next-turn'], 'next-step': nextTarget }

  let nextCallbacks: Record<string, JobCallbackEntry> | undefined
  const removedSet = removedIds.length > 0 ? new Set(removedIds) : undefined
  const insertedSet = insertedIds.length > 0 ? new Set(insertedIds) : undefined

  for (const [key, entry] of Object.entries(state.callbacks)) {
    if (entry.status !== 'pending') continue
    const reinserted = insertedSet?.has(entry.messageId) ?? false
    const removedCanceled = splice.outcome === 'canceled' && (removedSet?.has(entry.messageId) ?? false) && !reinserted && !entry.consumed
    if (reinserted && entry.inboxRemovedCanceled) {
      nextCallbacks ??= { ...state.callbacks }
      nextCallbacks[key] = { ...entry, inboxRemovedCanceled: false }
    } else if (removedCanceled && !entry.inboxRemovedCanceled) {
      nextCallbacks ??= { ...state.callbacks }
      nextCallbacks[key] = { ...entry, inboxRemovedCanceled: true }
    }
  }

  const humanIds = new Set(state.humanInboxIds)
  const claimedHuman = splice.outcome !== 'canceled' && removedIds.some(id => humanIds.has(id) && !insertedSet?.has(id))
  for (const id of removedIds) humanIds.delete(id)
  for (const message of splice.inserted) if (message.source.kind === 'user') humanIds.add(message.id)
  return {
    ...state,
    inbox: nextInbox,
    callbacks: nextCallbacks ?? state.callbacks,
    humanInboxIds: [...humanIds],
    wakeCount: claimedHuman ? 0 : state.wakeCount,
  }
}

function applyUserMessageEvent(
  state: JobCallbackProjectionState,
  event: Extract<SessionEvent, { type: 'user/message' }>,
): JobCallbackProjectionState {
  if (event.data.source.kind !== 'tool-jobs') return state
  let match: JobCallbackEntry | undefined
  if (event.data.source.jobId !== undefined) {
    const candidate = state.callbacks[event.data.source.jobId]
    if (candidate?.messageId === event.data.id) match = candidate
  } else {
    for (const candidate of Object.values(state.callbacks)) {
      if (candidate.messageId === event.data.id) {
        match = candidate
        break
      }
    }
  }
  if (match === undefined || match.consumed) return state
  return {
    ...state,
    inbox: state.inbox,
    callbacks: {
      ...state.callbacks,
      [match.jobId]: {
        ...match,
        consumed: true,
        inboxRemovedCanceled: false,
      },
    },
  }
}

/**
 * Host-only pure session projection tracking `tool-jobs` completion callbacks
 * and live inbox membership without scanning session history.
 */
export const jobCallbackProjectionDefinition: ProjectionDefinition<'tool-jobs/callbacks', JobCallbackProjectionState> = {
  key: 'tool-jobs/callbacks',
  stateSchema: jobCallbackProjectionSchema,
  init: (header: SessionHeader, _inheritedEventCount: SessionLogOffset) => emptyState(header.id),
  apply(state: JobCallbackProjectionState, event: SessionEvent): JobCallbackProjectionState {
    switch (event.type) {
      case 'job/callback':
        return applyJobCallbackEvent(state, event.data)
      case 'job/execution-timeout': {
        const entry = state.callbacks[event.data.jobId]
        if (event.data.owner !== state.owner || entry?.owner !== state.owner || entry.job?.status !== 'stopping'
          || entry.job.executionTimeout !== undefined) return state
        return { ...state, callbacks: { ...state.callbacks, [entry.jobId]: {
          ...entry, job: { ...entry.job, executionTimeout: { timeoutMs: event.data.timeoutMs, stopConfirmed: false } },
        } } }
      }
      case 'job/settled': {
        const entry = state.callbacks[event.data.jobId]
        if (event.data.owner !== state.owner || entry?.owner !== state.owner || entry.job?.status !== 'stopping'
          || !event.data.producerReported || event.data.executionTimeout?.stopConfirmed === false) return state
        const previous = entry.job
        const job: PublicJobSnapshot = {
          id: previous.id, kind: previous.kind, label: previous.label, startedAt: previous.startedAt,
          status: event.data.status, finishedAt: event.data.finishedAt,
          ...event.data.detail === undefined ? {} : { detail: event.data.detail },
          ...event.data.executionTimeout === undefined ? {} : { executionTimeout: { ...event.data.executionTimeout } },
        }
        return { ...state, callbacks: { ...state.callbacks, [entry.jobId]: { ...entry, job } } }
      }
      case 'job/callback-delivered':
        return applyJobCallbackDelivered(state, event.data)
      case 'job/callback-collection': {
        const entry = state.callbacks[event.data.jobId]
        if (event.data.owner !== state.owner || entry === undefined || entry.owner !== state.owner
          || entry.messageId !== event.data.messageId || entry.status === 'canceled') return state
        return { ...state, callbacks: { ...state.callbacks, [entry.jobId]: {
          ...entry,
          collection: {
            callId: event.data.callId, text: event.data.text, job: event.data.job,
            ...(event.data.truncation === undefined ? {} : { truncation: event.data.truncation }),
          },
        } } }
      }
      case 'job/callback-preparation-failed':
        if (event.data.owner !== state.owner || state.preparationFailures.includes(event.data.jobId)) return state
        return { ...state, preparationFailures: [...state.preparationFailures, event.data.jobId] }
      case 'job/callback-wake':
        if (event.data.owner !== state.owner) return state
        return { ...state, wakeCount: state.wakeCount + 1 }
      case 'agent/inbox/spliced':
        return applyInboxSpliceEvent(state, event)
      case 'user/message':
        return applyUserMessageEvent(state, event)
      case 'tool/result': {
        if (event.data.message.isError) return state
        const entry = Object.values(state.callbacks).find(item => item.collection?.callId === event.data.message.toolCallId)
        if (entry === undefined) return state
        return {
          ...state,
          callbacks: {
            ...state.callbacks,
            [entry.jobId]: {
              jobId: entry.jobId, owner: entry.owner, status: 'canceled', messageId: entry.messageId,
              deliveryMode: entry.deliveryMode, consumed: entry.consumed, inboxRemovedCanceled: false,
              reason: 'collected',
            },
          },
        }
      }
      default:
        return state
    }
  },
  stateVersion: 9,
}
