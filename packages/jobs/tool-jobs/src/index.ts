/**
 * Model-facing `job_output`, `job_list`, and `job_kill` tools over
 * `ctx.jobs`. Loading the plugin attaches the controller required by
 * producers. It also delivers completions the model has not already
 * collected to the owning non-subagent, non-archived agent: injected into a
 * busy owner's next step, or opening a turn on an idle one under the default
 * `wakeup` delivery (capped at 3 consecutive wakes by default unless
 * `maxConsecutiveWakes` overrides it, or disabled with `autoDelivery: false`).
 * Delivery records a durable `job/callback` pending intent first, confirms
 * `delivered` only after `sessions.flush` acknowledges persistence, and
 * withdraws pending notices when `job_output` collects them. An owner whose
 * provider cannot `resumePending` keeps idle notices pending with a diagnostic.
 * @module @deepseek-ai/dsh-tool-jobs
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { boundContextSummary, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { JobId, JobEvent, JobView, JobRead } from '@deepseek-ai/dsh-jobs'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-workspace'
import { publicJob, renderModelDelta, statusLine } from './render.ts'
import type { PublicJobSnapshot } from './render.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  DEFAULT_OUTPUT_LIMIT_BYTES,
  assertOutputLimit,
  boundPersistedOutput,
  boundSnapshotField,
  encodeJsonBytes,
  encodedTail,
  resolveOutputLimit,
} from './output-cap.ts'
import {
  classifyJobCallback,
  isMessageInInbox,
  isMessageInTarget,
  jobCallbackProjectionDefinition,
  type JobCallbackDeliveryMode,
  type JobCallbackEntry,
} from './callback-projection.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tool-jobs': { kind: 'tool-jobs'; readonly jobId?: JobId } & ContextFormed
  }
}

export const name = 'tool-jobs'
export const inject = ['tools', 'jobs', 'systemPrompt', 'sessions', 'sessionProjections']

/**
 * How an uncollected completion reaches an owner that is already idle: `wakeup`
 * opens a turn for it, `quiet` leaves it pending until something else wakes the
 * owner. A busy owner is injected either way.
 */
export type CompletionDelivery = 'quiet' | 'wakeup'

/** Configures bounded `job_output` waits and completion-notice delivery. */
export interface Config {
  /** Wait duration applied when `job_output` sets `wait` without `timeout_ms` (default 30s). */
  waitTimeoutMs?: number
  /** Hard cap on any single wait; a larger model-supplied `timeout_ms` is clamped down to it (default 10min). */
  maxWaitTimeoutMs?: number
  /** Whether automatic completion-notice delivery on settlement is enabled (default true). */
  autoDelivery?: boolean
  /** Whether a completion opens a turn on an idle owner (default `wakeup`). */
  completionDelivery?: CompletionDelivery
  /**
   * Turns one owner may have opened by completion wakes before the next
   * notice degrades to injection, reset by an input marked `source.kind: user`
   * (default 3). This marker does not prove human origin. Set it to adjust the bound where
   * a woken turn starts the job whose completion wakes it again, at the cost
   * of notices past the cap waiting silently for the next user input.
   */
  maxConsecutiveWakes?: number
  /**
   * Largest complete completion notice, in UTF-8 bytes, that carries the
   * job's output and final result inline (default 2048); a larger one, or one
   * over the producer's `outputLimitBytes`, leaves them for `job_output`. 0
   * never inlines. Must not exceed `defaultOutputLimitBytes`, because an
   * inlined notice and its held read are both persisted.
   */
  inlineOutputBytes?: number
  /**
   * Ceiling for one persisted job-output payload, in UTF-8 bytes, marker
   * included (default 1048576 = 1 MiB). It bounds the durable `job/callback`
   * held read, the `job/callback-collection` retry text, and the `job_output`
   * result derived from them. A producer's `outputLimitBytes` wins when it is
   * smaller; a larger producer cap is clamped here because this ceiling
   * protects the Session, and the clamp is logged once per job.
   */
  defaultOutputLimitBytes?: number
}

export const Config: z<Config> = z.object({
  waitTimeoutMs: z.number().min(1).default(30_000),
  maxWaitTimeoutMs: z.number().min(1).default(600_000),
  autoDelivery: z.boolean().default(true),
  completionDelivery: z.union(['quiet', 'wakeup'] as const).default('wakeup'),
  maxConsecutiveWakes: z.number().min(1).default(3),
  inlineOutputBytes: z.natural().default(2048),
  defaultOutputLimitBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_OUTPUT_LIMIT_BYTES),
})

/** Shared schema for job-control outputs. */
const PUBLIC_JOB_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    label: { type: 'string', required: true },
    status: {
      type: 'string',
      required: true,
      enum: ['running', 'stopping', 'completed', 'killed', 'failed'],
    },
    detail: { type: 'string' },
    executionTimeout: {
      type: 'object',
      additionalProperties: false,
      properties: {
        timeoutMs: { type: 'number', required: true },
        stopConfirmed: { type: 'boolean', required: true },
      },
    },
    startedAt: { type: 'integer', required: true },
    finishedAt: { type: 'integer' },
  },
} as const

const encoder = new TextEncoder()

function retainTail(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'tail', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}

function retainHead(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}

function fitWithSuffix(
  content: string,
  suffix: string,
  maxBytes: number | undefined,
  omitted: string,
): string {
  const complete = `${content}${suffix}`
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const fixed = `${content.endsWith(omitted.trimStart()) ? '' : omitted}${suffix}`
  const fixedBytes = encoder.encode(fixed).byteLength
  // The fixed part leads with the truncation marker: keep its head so an
  // oversized status line cannot hide that content was dropped.
  if (fixedBytes >= maxBytes) return retainHead(fixed, maxBytes)
  return `${retainTail(content, maxBytes - fixedBytes)}${fixed}`
}

/** Reserve kept for the shortest truncation marker, in JSON-encoded bytes. */
const MARKER_FLOOR_BYTES = 48

/** Persisted truncation accounting, carried as structured facts in an event. */
interface PersistedTruncationFacts {
  /** UTF-8 bytes this read handed to the ceiling, before it was bounded. */
  readonly originalBytes: number
  /** UTF-8 bytes retained in the persisted payload. */
  readonly keptBytes: number
  /** UTF-8 bytes omitted from the payload this read bounded. */
  readonly omittedBytes: number
  /** Cumulative produced bytes when the ring already dropped bytes this read never saw. */
  readonly producedBytes?: number | undefined
}

/**
 * Facts describing a payload that dropped bytes, or undefined when it kept
 * everything. Persisting these lets a payload too small for a readable marker
 * still record that it was truncated.
 * @param originalBytes - UTF-8 bytes before truncation.
 * @param keptBytes - UTF-8 bytes persisted.
 * @returns the accounting, or undefined when nothing was dropped.
 */
function truncationFactsOf(
  originalBytes: number,
  keptBytes: number,
  producedBytes?: number,
): PersistedTruncationFacts | undefined {
  if (originalBytes <= keptBytes && (producedBytes === undefined || producedBytes <= keptBytes)) return undefined
  return {
    originalBytes,
    keptBytes,
    omittedBytes: Math.max(0, originalBytes - keptBytes),
    ...(producedBytes !== undefined && producedBytes > originalBytes ? { producedBytes } : {}),
  }
}

/**
 * Bound a job snapshot for persistence. The registry keeps the producer's raw
 * label and detail; a Session event and a tool result instead carry a fixed
 * small budget per field with an explicit omission marker, so one event line
 * stays bounded however long the producer text grows.
 * @param summary - the model-safe snapshot.
 * @returns a bounded copy, marker included when a field was cut.
 */
function boundedSnapshot(summary: {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: PublicJobSnapshot['status']
  readonly startedAt: number
  readonly detail?: string | undefined
  readonly finishedAt?: number | undefined
  readonly executionTimeout?: JobView['executionTimeout']
}): PublicJobSnapshot {
  const bounded: PublicJobSnapshot = {
    id: summary.id,
    kind: summary.kind,
    label: boundSnapshotField(summary.label).text,
    status: summary.status,
    startedAt: summary.startedAt,
    ...(summary.finishedAt === undefined ? {} : { finishedAt: summary.finishedAt }),
    ...(summary.executionTimeout === undefined ? {} : { executionTimeout: { ...summary.executionTimeout } }),
  }
  return summary.detail === undefined
    ? bounded
    : { ...bounded, detail: boundSnapshotField(summary.detail).text }
}

/**
 * Clamp a producer-capped payload by the deployment's encoded ceiling too: the
 * producer's contract bounds raw UTF-8 bytes, but JSON escaping can multiply
 * the bytes a Session stores, so the persisted record must still fit the
 * encoded ceiling. Producers keep their own (silent) byte contract; the
 * structured facts carry the loss.
 * @param text - payload already bounded by the producer's own cap.
 * @param encodedLimit - encoded-byte ceiling for the persisted payload.
 * @returns the payload unchanged when it fits, otherwise an encoded-byte tail.
 */
function clampEncoded(text: string, encodedLimit: number): string {
  return encodeJsonBytes(text) <= encodedLimit ? text : encodedTail(text, encodedLimit)
}

/**
 * Bound the persisted snapshot of one registry projection.
 * @param job - the registry projection.
 * @returns a bounded model-safe snapshot.
 */
function snapshotOfJob(job: JobView): PublicJobSnapshot {
  return boundedSnapshot(publicJob(job))
}

/**
 * Bound one rendered tool result by both the UTF-8 cap and the deployment's
 * encoded ceiling. A listing or other single-text render bounded only by raw
 * bytes can still expand 2x-6x inside a JSON record when labels or output
 * escape, so the encoded ceiling applies here as well, with its own explicit
 * marker when it drops content.
 * @param content - the rendered content blocks.
 * @param maxBytes - the caller's UTF-8 byte cap.
 * @param encodedCeiling - maximum JSON-encoded bytes for the rendered text.
 * @returns bounded content blocks, or undefined when this render is not a single text block.
 */
function boundRenderedBlocks(
  content: readonly ContentBlock[],
  maxBytes: number,
  encodedCeiling: number,
): ContentBlock[] | undefined {
  const bounded = boundSingleText(content, maxBytes)
  const boundedText = bounded === undefined ? undefined : rawSingleText(bounded)
  if (boundedText === undefined) return bounded
  if (encodeJsonBytes(boundedText) <= encodedCeiling) return bounded
  const fixed = '\n[result truncated]'
  const fixedBytes = encodeJsonBytes(fixed)
  return [{
    type: 'text',
    text: fixedBytes >= encodedCeiling
      ? retainHead(fixed, encodedCeiling)
      : `${encodedTail(boundedText, encodedCeiling - fixedBytes)}${fixed}`,
  }]
}

/**
 * Clamp a rendered job result by the deployment's encoded ceiling: a result
 * already bounded by a small producer cap can still exceed the Session's
 * encoded budget when its payload escapes, so the model-facing text is held to
 * the same encoded ceiling and an explicit marker is kept at the head.
 * @param text - the candidate result text.
 * @param content - the raw output text the result wraps.
 * @param suffix - the status suffix appended after the output.
 * @param encodedCeiling - maximum encoded bytes for the rendered text.
 * @returns the text unchanged when it fits, otherwise a marked clamped text.
 */
function clampRenderedText(
  text: string,
  content: string,
  suffix: string,
  encodedCeiling: number,
): string {
  if (encodeJsonBytes(text) <= encodedCeiling) return text
  const fixed = `\n[output truncated]${suffix}`
  const fixedBytes = encodeJsonBytes(fixed)
  if (fixedBytes >= encodedCeiling) return retainHead(fixed, encodedCeiling)
  return `${encodedTail(content, encodedCeiling - fixedBytes)}${fixed}`
}

/**
 * One-line account of a settled job for the `notice` form's collapsed row.
 * @param job - the settled job.
 * @returns its kind, label, and status, bounded like every notice summary.
 */
function completionSummary(job: JobView): string {
  return boundContextSummary(`${job.kind} ${job.label} ${statusLine(boundedSnapshot(publicJob(job)))}`)
}

/**
 * The job's label as a notice names it: the first non-empty line, bounded
 * like a notice summary. The model wrote the full command and holds the job id.
 * @param job - the settled job.
 * @returns ` (kind: label) finished [status: …]`.
 */
function noticeDetail(job: JobView): string {
  const text = job.label.trimStart()
  const newline = text.indexOf('\n')
  const label = boundContextSummary(newline === -1 ? text : `${text.slice(0, newline)}…`)
  return ` (${job.kind}: ${label}) ${job.status === 'stopping' ? 'reported stopping when this notice was recorded' : 'finished'} ${statusLine(boundedSnapshot(publicJob(job)))}`
}

/**
 * The notice that carries the job's output and final result, when the
 * complete text fits both `maxBytes` and the producer's cap.
 * @param job - the settled job.
 * @param output - the consuming read taken at settlement.
 * @param maxBytes - the configured inline bound.
 * @returns the notice text, or undefined when it does not fit.
 */
function inlineCompletionNotice(job: JobView, output: string, maxBytes: number): string | undefined {
  const head = `background job ${job.id}${noticeDetail(job)}`
  const outputLabel = job.executionTimeout === undefined ? 'Output' : 'Partial output'
  const text = (output.length === 0 ? `${head}. No new output.` : `${head}. ${outputLabel}:\n${output.replace(/\n$/, '')}`) + timeoutRecovery(job)
  const bytes = encoder.encode(text).byteLength
  return bytes <= maxBytes && bytes <= (job.outputLimitBytes ?? Infinity) ? text : undefined
}

/** Recovery guidance accompanies both inline and deferred timeout output. */
function timeoutRecovery(job: JobView): string {
  if (job.executionTimeout === undefined && job.status !== 'stopping') return ''
  const stop = job.executionTimeout?.stopConfirmed === true
    ? 'The producer confirmed execution resource release.'
    : 'At the time this notice was recorded, stopping was unconfirmed; the operation may still run. Check the latest state with job_output. Diagnose it without starting an overlapping copy of the same operation.'
  return `\n${stop} Output may be partial; use job_output for retained output and the latest state. Narrow the scope, split work into batches, or choose another method. Do not repeat the same operation indefinitely.`
}

function fitCompletionNotice(job: JobView): string {
  const prefix = `background job ${job.id}`
  const detail = noticeDetail(job)
  const action = job.executionTimeout === undefined && job.status !== 'stopping' ? '\nDone; job_output.' : timeoutRecovery(job)
  const complete = `${prefix}${detail}. Read its output with job_output.${timeoutRecovery(job)}`
  const maxBytes = job.outputLimitBytes
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const omitted = '\n[notice truncated]'
  const fixed = `${prefix}${omitted}${action}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes <= maxBytes) {
    return fixedBytes === maxBytes
      ? fixed
      : `${prefix}${retainHead(detail, maxBytes - fixedBytes)}${omitted}${action}`
  }
  const compact = `${prefix}${action}`
  const compactBytes = encoder.encode(compact).byteLength
  if (compactBytes <= maxBytes) return compact
  // A partial UUID cannot identify the job. Point the model at the listing instead.
  const recovery = 'background job ended; use job_list for id.'
  if (encoder.encode(recovery).byteLength <= maxBytes) return recovery
  return retainHead('job_list', maxBytes)
}

function rawSingleText(content: readonly ContentBlock[]): string | undefined {
  if (content.length !== 1) return undefined
  const block = content[0]
  if (block?.type !== 'text') return undefined
  return block.text
}

function boundSingleText(content: readonly ContentBlock[], maxBytes: number): ContentBlock[] | undefined {
  const text = rawSingleText(content)
  if (text === undefined) return undefined
  return [{
    type: 'text',
    text: fitWithSuffix(text, '', maxBytes, '\n[result truncated]'),
  }]
}

/**
 * The ceiling for the job a `job_output` or `job_kill` call names: the
 * producer's cap when smaller, else the deployment ceiling. An unknown job
 * still gets the deployment ceiling, so one `job_output` result can never
 * exceed the configured bound.
 */
function visibleOutputLimit(ctx: Context, exec: ToolExecution, defaultLimit: number): number {
  if (exec.name !== 'job_output' && exec.name !== 'job_kill') return defaultLimit
  const jobId = (exec.arguments as { job_id?: unknown } | null | undefined)?.job_id
  const producer = typeof jobId === 'string' && jobId.length > 0
    ? ctx.jobs.list(exec.agent?.id).find(job => job.id === jobId)?.outputLimitBytes
    : undefined
  return resolveOutputLimit(producer, defaultLimit)
}

/** Validate the non-empty constraint that ParameterSchemaSpec cannot express. */
function validateJobId(value: string): JobId {
  if (value.length === 0) {
    throw new ToolArgsError([`invalid job_id: expected a non-empty string, got ${JSON.stringify(value)}`])
  }
  return brandString<JobId>(value)
}

/** Pending presentation shared by the three generic job controls. */
function presentJobCall(title: string, kind: 'read' | 'execute', rawInput?: string): GenericCallView {
  return { card: 'generic', title, kind, ...rawInput !== undefined ? { rawInput } : {} }
}

function isSubagentSession(session: Session): boolean {
  return session.header.origin === 'subagent'
}

function isArchivedSession(ctx: Context, sessionId: SessionId): boolean {
  const archived = ctx.get('workspaceRegistry')?.archivedSessionIds
  if (archived === undefined) return false
  for (const id of archived) {
    if (id === sessionId) return true
  }
  return false
}

/** The consuming read as the model sees it: the delta, then the result once, then the status line. */
function readBody(read: JobRead): { text: string; job: PublicJobSnapshot } {
  const delta = renderModelDelta(read.chunks, read.lossy, read.job.output.spillPaths ?? [])
  const text = read.result === undefined
    ? delta
    : `${delta}${delta.length > 0 && !delta.endsWith('\n') ? '\n' : ''}${read.result}`
  return { text, job: publicJob(read.job) }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const waitDefault = config.waitTimeoutMs ?? 30_000
  const waitCap = config.maxWaitTimeoutMs ?? 600_000
  const autoDelivery = config.autoDelivery ?? true
  const delivery = config.completionDelivery ?? 'wakeup'
  const wakeBudget = config.maxConsecutiveWakes ?? 3
  const inlineBytes = config.inlineOutputBytes ?? 2048
  const defaultOutputLimitBytes = assertOutputLimit(config.defaultOutputLimitBytes ?? DEFAULT_OUTPUT_LIMIT_BYTES)
  if (inlineBytes > defaultOutputLimitBytes) {
    throw new Error(`tool-jobs: inlineOutputBytes (${inlineBytes}) exceeds defaultOutputLimitBytes (${defaultOutputLimitBytes}); an inlined notice and its held read must fit the persisted-output ceiling`)
  }

  if (autoDelivery && ctx.jobs.events.beforeSettled === undefined) {
    throw new Error('tool-jobs: autoDelivery requires a job registry with beforeSettled support; disable autoDelivery for legacy registries')
  }
  if (waitDefault > waitCap) {
    throw new Error(`tool-jobs: waitTimeoutMs (${waitDefault}) exceeds maxWaitTimeoutMs (${waitCap})`)
  }
  // A budget is a count of turns: a fraction never names a turn, and
  // `Infinity` would spell an "unbounded" that finite budgets forbid.
  if (!Number.isSafeInteger(wakeBudget) || wakeBudget < 1) {
    throw new Error(`tool-jobs: maxConsecutiveWakes (${wakeBudget}) must be a positive whole number of turns`)
  }

  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })

  const callbacksProjection = await ctx.sessionProjections.register(jobCallbackProjectionDefinition)
  // The context can be disposed while registration is awaiting.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  if (disposed) {
    await callbacksProjection.dispose()
    return
  }

  // Callbacks this exact Agent instance has already been woken for, preventing duplicate wakes.
  const dispatchedInProcess = new WeakMap<Agent, Set<JobId>>()
  const collectedInProcess = new WeakMap<Agent, Set<JobId>>()
  const consumedCollections = new WeakMap<Agent, Set<JobId>>()
  const pendingCollections = new WeakMap<Agent, Set<JobId>>()
  // Receipts appended whose flush was not acknowledged; retried by flushing only, never re-appended.
  const unflushedReceipts = new WeakMap<Agent, Set<JobId>>()
  const unflushedWakes = new WeakMap<Agent, Set<JobId>>()
  const recoveringAgents = new WeakSet<Agent>()
  const recoveryRequested = new WeakSet<Agent>()
  // Agents inside their `agent/created` dispatch: not registered yet, but already ours to drive.
  const creatingAgents = new WeakSet<Agent>()
  const warnedMissingResume = new WeakSet<Agent>()

  const markAgentJob = (map: WeakMap<Agent, Set<JobId>>, agent: Agent, jobId: JobId): void => {
    let set = map.get(agent)
    if (set === undefined) {
      set = new Set<JobId>()
      map.set(agent, set)
    }
    set.add(jobId)
  }
  const hasAgentJob = (map: WeakMap<Agent, Set<JobId>>, agent: Agent, jobId: JobId): boolean =>
    map.get(agent)?.has(jobId) ?? false

  // Producer caps above the deployment ceiling are clamped rather than honored;
  // say so once per job, without letting the bookkeeping grow with job count.
  const clampedOutputLimits = new Set<JobId>()
  /** Effective ceiling for one job's persisted payload, noting a clamped producer cap once. */
  const effectiveOutputLimit = (jobId: JobId, producerLimit: number | undefined): number => {
    const limit = resolveOutputLimit(producerLimit, defaultOutputLimitBytes)
    if (producerLimit !== undefined && producerLimit > defaultOutputLimitBytes && !clampedOutputLimits.has(jobId)) {
      if (clampedOutputLimits.size >= 1024) clampedOutputLimits.clear()
      clampedOutputLimits.add(jobId)
      ctx.logger.warn(`tool-jobs: job "${jobId}" producer outputLimitBytes ${producerLimit} exceeds defaultOutputLimitBytes ${defaultOutputLimitBytes}; persisting at most ${defaultOutputLimitBytes} bytes`)
    }
    return limit
  }
  // A capped payload reserves everything the persisted record carries besides
  // its text: the tool result's status line and the bounded snapshot metadata,
  // both measured in JSON-encoded bytes because that is what the Session
  // stores. The marker keeps a floor so a reserved status can never squeeze it
  // out, and the reserve never consumes the whole ceiling.
  // It counts only the metadata and status this record really carries; the
  // remaining fixed event fields are covered by the documented envelope
  // allowance instead of being conflated with the payload ceiling.
  const snapshotReserve = (limit: number, snapshot: PublicJobSnapshot): number =>
    Math.min(limit - 1, Math.max(
      MARKER_FLOOR_BYTES,
      encodeJsonBytes(`\n${statusLine(snapshot)}`) + encodeJsonBytes(JSON.stringify(snapshot)),
    ))

  const outputLimits = new WeakMap<ToolExecution, number>()
  ctx.on('tools/pre-execute', (exec, next) => {
    // A durable collection intent can hold the producer's cap after the live
    // registry entry is gone; it is the stricter source when it exists.
    let producerLimit: number | undefined
    if (exec.name === 'job_output' && exec.agent !== undefined) {
      const id = (exec.arguments as { job_id?: unknown } | null | undefined)?.job_id
      if (typeof id === 'string') {
        const entry = callbacksProjection.stateOf(exec.agent.session).callbacks[id]
        if (entry?.owner === exec.agent.id) producerLimit = entry.outputLimitBytes
      }
    }
    outputLimits.set(exec, producerLimit === undefined
      ? visibleOutputLimit(ctx, exec, defaultOutputLimitBytes)
      : resolveOutputLimit(producerLimit, defaultOutputLimitBytes))
    return next()
  }, { prepend: true })
  const finalizeJobContent: NonNullable<ToolDefinition['finalizeContent']> = (exec, result) => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec, defaultOutputLimitBytes)
    outputLimits.delete(exec)
    if (exec.name === 'job_output' && !result.isError) {
      // This definition owns and schema-validates the canonical value. Preserve
      // its output/status split only while policy left the default rendering intact.
      const value = result.value as unknown as { text: string; job: PublicJobSnapshot }
      const body = value.text.length > 0 ? value.text : '(no new output)'
      const content = body.endsWith('\n') ? body.slice(0, -1) : body
      // A bounded status keeps an oversized detail from crowding out the
      // truncation marker the result must still carry.
      const suffix = `\n${statusLine(boundedSnapshot(value.job))}`
      if (rawSingleText(result.content) === `${content}${suffix}`) {
        const fitted = fitWithSuffix(content, suffix, maxBytes, '\n[output truncated]')
        return [{
          type: 'text',
          text: clampRenderedText(fitted, content, suffix, defaultOutputLimitBytes),
        }]
      }
    }
    return boundRenderedBlocks(result.content, maxBytes, defaultOutputLimitBytes)
  }

  // Producers may start work only while a controller is attached.
  ctx.jobs.attachController('tool-jobs')

  // Cross-call guidance follows the filesystem sections and precedes product sections.
  ctx.systemPrompt.section({
    name: 'tool:jobs',
    order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS'),
    text: 'Track every background job id you start. You are notified in-session when a job finishes — do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job\'s work. Before giving a final answer, collect every still-relevant job with job_output (set wait: true only when you are genuinely blocked on it), and job_kill jobs that stopped mattering.',
    retirement: 'The background-job tools are no longer available. Their guidance no longer applies.',
  })

  // Live jobs whose kill the model itself requested through `job_kill`: that
  // tool result is the model's delivery, so the settlement notice would only
  // repeat it. A wait needs no entry here — the registry reports a settlement
  // that released a live wait as `awaited`, whichever plugin was waiting.
  const { killedByModel, releasedReads, suppressedSettlements } = ctx.jobs.completionClaims

  // Waits this plugin ended on next-step input whose consuming read has not
  // committed yet. A settlement inside that window is carried by that read's
  // terminal state and result, so its notice would repeat them; the registry
  // cannot report it `awaited`, because releasing the wait already left the
  // waiter set. One pending claim per released read keeps parallel waits on the
  // same job covered until the last of their reads commits.
  /** Terminal settlements share callback delivery with unconfirmed-stop diagnostics. */
  type SettledEvent = Extract<JobEvent, { type: 'settled' }>
  type NoticeEvent = SettledEvent | Extract<JobEvent, { type: 'stop-unconfirmed' }>
  const beginReleasedRead = (id: JobId): (() => void) => {
    const claim = releasedReads.get(id) ?? { pending: 0 }
    releasedReads.set(id, claim)
    claim.pending += 1
    return () => {
      claim.pending -= 1
      if (claim.pending !== 0) return
      releasedReads.delete(id)
      // Every released read committed: the result carried the settlement.
      const pending = suppressedSettlements.get(id)
      if (pending === undefined) return
      const owner = pending.job.owner === undefined ? undefined : ctx.get('agents')?.get(pending.job.owner)
      if (owner !== undefined && hasAgentJob(pendingCollections, owner, id)) return
      suppressedSettlements.delete(id)
      if (owner !== undefined && callbacksProjection.stateOf(owner.session).callbacks[id] !== undefined) {
        void ctx.jobs.runAgentDeliveryTransaction(owner, async () => { await processCallbackEntry(owner, id) })
          .catch((error: unknown) => { ctx.logger.warn(`tool-jobs: released delivery failed for ${id}: ${String(error)}`) })
      } else {
        deliverSettlement(pending)
      }
    }
  }

  const chooseDeliveryMode = (owner: Agent): JobCallbackDeliveryMode => {
    if (delivery === 'wakeup' && owner.status === 'idle') {
      const spent = callbacksProjection.stateOf(owner.session).wakeCount
      if (spent < wakeBudget) return 'followup'
    }
    return 'inject'
  }

  const isCurrentOwner = (owner: Agent): boolean =>
    !disposed && (creatingAgents.has(owner) || ctx.get('agents')?.get(owner.id) === owner)

  // A false or throwing flush is never a durable confirmation; the entry stays pending for a later retry.
  const flushOwner = async (owner: Agent, jobId: JobId): Promise<boolean> => {
    try {
      return await ctx.sessions.flush(owner.session)
    } catch (error: unknown) {
      ctx.logger.warn(`tool-jobs: session flush failed for ${jobId}: ${String(error)}`)
      return false
    }
  }

  const supportsResume = (owner: Agent): boolean => {
    if (typeof owner.resumePending === 'function') return true
    if (!warnedMissingResume.has(owner)) {
      warnedMissingResume.add(owner)
      ctx.logger.warn(`tool-jobs: agent ${owner.id} cannot resume pending inbox work; idle completion notices stay pending until it can`)
    }
    return false
  }

  // Wakes the driver for an already durable, receipted next-turn notice, at most once per Agent and job.
  const wakeOwner = async (owner: Agent, jobId: JobId, messageId: MessageId): Promise<void> => {
    if (hasAgentJob(dispatchedInProcess, owner, jobId)) return
    if (!autoDelivery || delivery !== 'wakeup' || !isCurrentOwner(owner) || owner.status !== 'idle') return
    if (isSubagentSession(owner.session) || isArchivedSession(ctx, owner.id)) return
    const state = callbacksProjection.stateOf(owner.session)
    if (state.callbacks[jobId]?.owner !== owner.id || state.callbacks[jobId].status !== 'delivered'
      || hasAgentJob(pendingCollections, owner, jobId) || hasAgentJob(collectedInProcess, owner, jobId)
      || !isMessageInTarget(state, messageId, 'next-turn')) return
    if (!supportsResume(owner)) return
    if (!hasAgentJob(unflushedWakes, owner, jobId)) {
      if (state.wakeCount >= wakeBudget) return
      owner.session.append('job/callback-wake', { jobId, owner: owner.id, messageId })
      markAgentJob(unflushedWakes, owner, jobId)
    }
    // Retry a failed flush without a second reservation in this process.
    // A fresh Agent reserves again, bounding repeated restart wake attempts.
    if (!await flushOwner(owner, jobId)) return
    unflushedWakes.get(owner)?.delete(jobId)
    // Status may change while the persistence flush is pending.
    const latest = callbacksProjection.stateOf(owner.session)
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    if (!isCurrentOwner(owner) || owner.status !== 'idle' || latest.callbacks[jobId]?.status !== 'delivered'
      || hasAgentJob(pendingCollections, owner, jobId) || hasAgentJob(collectedInProcess, owner, jobId)
      || !isMessageInTarget(latest, messageId, 'next-turn')) return
    markAgentJob(dispatchedInProcess, owner, jobId)
    try {
      owner.resumePending?.()
    } catch (error: unknown) {
      dispatchedInProcess.get(owner)?.delete(jobId)
      ctx.logger.warn(`tool-jobs: resumePending failed for ${jobId}: ${String(error)}`)
    }
  }

  const confirmDelivered = async (
    owner: Agent,
    entry: JobCallbackEntry,
    deliveryMode: JobCallbackDeliveryMode,
    wake: boolean,
  ): Promise<void> => {
    if (!await flushOwner(owner, entry.jobId)) return
    if (!isCurrentOwner(owner)) return
    const latest = callbacksProjection.stateOf(owner.session).callbacks[entry.jobId]
    if (latest === undefined || latest.status !== 'pending') return
    if (classifyJobCallback(callbacksProjection.stateOf(owner.session), entry.jobId) === 'inbox-canceled') {
      owner.session.append('job/callback', {
        jobId: latest.jobId, owner: latest.owner, status: 'canceled', messageId: latest.messageId,
        reason: 'inbox-canceled', canceledAt: Date.now(),
      })
      await flushOwner(owner, entry.jobId)
      return
    }
    owner.session.append('job/callback-delivered', {
      jobId: entry.jobId,
      owner: entry.owner,
      messageId: entry.messageId,
      deliveryMode,
      ...(latest.held !== undefined ? { held: latest.held } : {}),
      deliveredAt: Date.now(),
    })
    if (!await flushOwner(owner, entry.jobId)) markAgentJob(unflushedReceipts, owner, entry.jobId)
    if (wake && deliveryMode === 'followup') await wakeOwner(owner, entry.jobId, entry.messageId)
  }

  const unavailableAfterRestart = (owner: Agent, entry: JobCallbackEntry): boolean =>
    entry.collection === undefined && entry.inline !== true && (entry.held === undefined || entry.job === undefined)
    && !ctx.jobs.list(owner.id).some(job => job.id === entry.jobId)

  const unavailableMessage = (message: UserMessage, entry: JobCallbackEntry): UserMessage => {
    let text: string
    if (entry.job?.status === 'stopping' || entry.job?.executionTimeout?.stopConfirmed === false) {
      const expiry = entry.job.executionTimeout === undefined
        ? '' : ` exceeded its total execution wall-clock limit of ${entry.job.executionTimeout.timeoutMs}ms and`
      text = `Background job ${entry.jobId}${expiry} has unconfirmed resource release; its state after restart is unknown. Diagnose the original operation without starting an overlapping copy. Narrow the scope, split work into batches, or choose another method. Output may be partial and unavailable after restart.`
    } else {
      text = entry.held === undefined
        ? `Background job ${entry.jobId} finished; its output is unavailable after restart.`
        : `Background job ${entry.jobId} finished; output was retained but cannot be retrieved after restart.`
    }
    return { ...message, content: [{ type: 'text', text }] }
  }

  const processCallbackEntry = async (owner: Agent, jobId: JobId): Promise<void> => {
    if (!isCurrentOwner(owner) || releasedReads.has(jobId)) return
    const state = callbacksProjection.stateOf(owner.session)
    const entry = state.callbacks[jobId]
    if (entry === undefined || entry.owner !== owner.id || entry.status !== 'pending'
      || hasAgentJob(pendingCollections, owner, jobId) || hasAgentJob(collectedInProcess, owner, jobId)) return
    const kind = classifyJobCallback(state, jobId)
    switch (kind) {
      case 'absent':
      case 'confirmed':
      case 'canceled':
        return
      case 'inbox-canceled': {
        owner.session.append('job/callback', {
          jobId: entry.jobId,
          owner: entry.owner,
          status: 'canceled',
          messageId: entry.messageId,
          reason: 'inbox-canceled',
          canceledAt: Date.now(),
        })
        await flushOwner(owner, jobId)
        return
      }
      case 'consumed-unconfirmed': {
        // Already consumed: only the receipt is missing; never enqueue or wake.
        await confirmDelivered(owner, entry, entry.deliveryMode, false)
        return
      }
      case 'enqueued-unconfirmed': {
        // The durable inbox lane is the truth; the intent's predicted mode may be stale after a lane change.
        const actualMode: JobCallbackDeliveryMode = isMessageInTarget(state, entry.messageId, 'next-turn') ? 'followup' : 'inject'
        await confirmDelivered(owner, entry, actualMode, actualMode === 'followup')
        return
      }
      case 'intent-only': {
        if (!autoDelivery || isSubagentSession(owner.session) || isArchivedSession(ctx, owner.id)) return
        if (entry.message === undefined) return
        const message = unavailableAfterRestart(owner, entry) ? unavailableMessage(entry.message, entry) : entry.message
        const mode = chooseDeliveryMode(owner)
        if (mode === 'followup' && !supportsResume(owner)) return
        try {
          if (mode === 'followup') owner.send(message, 'next-turn', false)
          else owner.inject(message)
        } catch (error: unknown) {
          // `send` splices durably before returning; a throw after the splice must not enqueue the same id twice.
          if (!isMessageInInbox(callbacksProjection.stateOf(owner.session), message.id)) throw error
          ctx.logger.warn(`tool-jobs: enqueue reported an error after the inbox splice for ${jobId}: ${String(error)}`)
        }
        await confirmDelivered(owner, entry, mode, mode === 'followup')
      }
    }
  }

  // Receipted next-turn notices still parked in the inbox: the receipt is durable, only the wake is owed.
  const wakeableReceipts = (owner: Agent): readonly JobCallbackEntry[] => {
    const state = callbacksProjection.stateOf(owner.session)
    return Object.values(state.callbacks).filter(entry =>
      entry.owner === owner.id
      && entry.status === 'delivered'
      && entry.deliveryMode === 'followup'
      && !hasAgentJob(pendingCollections, owner, entry.jobId)
      && !hasAgentJob(collectedInProcess, owner, entry.jobId)
      && !entry.consumed
      && isMessageInTarget(state, entry.messageId, 'next-turn'))
  }

  const recoverOwnerCallbacks = async (owner: Agent): Promise<void> => {
    if (!isCurrentOwner(owner)) return
    if (recoveringAgents.has(owner)) {
      recoveryRequested.add(owner)
      return
    }
    recoveringAgents.add(owner)
    try {
      await ctx.jobs.runAgentDeliveryTransaction(owner, async () => {
        const state = callbacksProjection.stateOf(owner.session)
        // A fork inherits the parent's inbox, but its jobs remain parent-owned.
        // Withdraw inherited completion notices before the child can consume them.
        let removedForeign = false
        for (const id of state.foreignCallbackIds) {
          if (isMessageInInbox(state, id)) removedForeign = owner.inbox.remove(id) || removedForeign
        }
        for (const entry of Object.values(state.callbacks)) {
          if (entry.owner === owner.id && entry.status === 'canceled' && entry.reason === 'removed'
            && isMessageInInbox(state, entry.messageId)) {
            removedForeign = owner.inbox.remove(entry.messageId) || removedForeign
          }
          if (entry.owner !== owner.id || entry.status === 'canceled' || entry.consumed || !unavailableAfterRestart(owner, entry)) continue
          const queued = [...owner.inbox.nextTurn, ...owner.inbox.nextStep].find(message => message.id === entry.messageId)
          if (queued !== undefined) {
            const replacement = unavailableMessage(queued, entry)
            if (JSON.stringify(queued.content) !== JSON.stringify(replacement.content)) {
              removedForeign = owner.inbox.replace(entry.messageId, replacement) || removedForeign
            }
          }
        }
        if (removedForeign) await ctx.sessions.flush(owner.session)
        const retryReceipts = [...unflushedReceipts.get(owner) ?? []]
        const recoverableIds: JobId[] = []
        for (const entry of Object.values(state.callbacks)) {
          if (entry.owner === owner.id && entry.status === 'pending') recoverableIds.push(entry.jobId)
        }
        if (recoverableIds.length === 0 && retryReceipts.length === 0 && wakeableReceipts(owner).length === 0) return
        for (const id of retryReceipts) {
          let ok = false
          try {
            ok = await ctx.sessions.flush(owner.session)
          } catch {
            ok = false
          }
          if (ok) unflushedReceipts.get(owner)?.delete(id)
        }
        for (const id of recoverableIds) {
          await processCallbackEntry(owner, id)
        }
        // Same drive path as a fresh receipt: no re-insert, no extra receipt; wakeOwner dedupes per Agent and job.
        for (const entry of wakeableReceipts(owner)) {
          await wakeOwner(owner, entry.jobId, entry.messageId)
        }
      })
    } finally {
      recoveringAgents.delete(owner)
      if (recoveryRequested.delete(owner)) scheduleRecovery(owner)
    }
  }

  const scheduleRecovery = (owner: Agent): void => {
    void recoverOwnerCallbacks(owner).catch((error: unknown) => {
      ctx.logger.warn(`tool-jobs: callback recovery failed for session "${owner.id}": ${String(error)}`)
    })
  }

  ctx.on('agent/inbox/claimed', ({ agent }) => {
    scheduleRecovery(agent)
  })

  ctx.on('agent/inbox/inserted', ({ agent }) => {
    scheduleRecovery(agent)
  })

  // Creation and resume drive the same recovery transaction; this listener must not await idleness or its owner's disposal.
  ctx.on('agent/created', async ({ agent }) => {
    if (disposed) return
    creatingAgents.add(agent)
    try {
      await recoverOwnerCallbacks(agent)
    } catch (error: unknown) {
      ctx.logger.warn(`tool-jobs: creation-time callback recovery failed for session ${agent.id}: ${String(error)}`)
    } finally {
      creatingAgents.delete(agent)
    }
  })

  ctx.on('session/event', (session, latest) => {
    const owner = ctx.get('agents')?.get(session.id)
    if (owner !== undefined && owner.session === session) {
      if (latest.type === 'tool/result' && latest.data.message.isError) {
        for (const entry of Object.values(callbacksProjection.stateOf(session).callbacks)) {
          if (entry.collection?.callId === latest.data.message.toolCallId) collectedInProcess.get(owner)?.delete(entry.jobId)
        }
      }
      scheduleRecovery(owner)
    }
  })

  // A busy owner is injected: the notice waits in its next-step inbox, which
  // the turn cannot close over, so jobs settling together cost one step. An
  // idle owner is woken instead, because an undelivered notice is a completion
  // the model never learns about. Either way, disposal before delivery
  // discards it with the owner, and a teardown settlement has no reader left.
  // A settlement this plugin's own released wait is about to collect is
  // skipped too, so the model receives it once, in that tool result.
  //
  // The registry routes each settlement to the scope this plugin was mounted
  // under, so a mount under one preset never sees another preset's agents;
  // this listener owns delivery, not the choice of whom to deliver to.
  /**
   * Deliver one settlement that no caller already collected.
   * @param event - the settlement to announce.
   */
  const deliverSettlement = (event: NoticeEvent): void => {
    if (!autoDelivery || disposed || (event.type === 'settled' && event.cause === 'teardown') || event.job.owner === undefined) return
    // The destination is the agent registered for the owner session now. An
    // owned job needed the agent registry to start, so the registry is only
    // absent here when it left before settlement — and then no inbox is left.
    const owner = ctx.get('agents')?.get(event.job.owner)
    if (owner === undefined) return
    if (isSubagentSession(owner.session) || isArchivedSession(ctx, owner.id)) return
    const currentState = callbacksProjection.stateOf(owner.session)
    if (currentState.callbacks[event.job.id] !== undefined) return
    // A stream longer than the bound cannot fit, so the read stays in the
    // registry. A read whose result makes the notice too long is held for
    // `job_output`, whose result the tool pipeline bounds and spills.
    const preview = event.type === 'settled' && inlineBytes > 0 && event.job.output.total <= inlineBytes
      ? ctx.jobs.previewRead(event.job.id, event.job.owner)
      : undefined
    const held = preview === undefined ? undefined : readBody(preview).text
    const inline = held === undefined ? undefined : inlineCompletionNotice(event.job, held, inlineBytes)
    // The durable intent must respect the same ceiling as a later read: an
    // inline notice already fits `inlineOutputBytes`, while a held read can
    // still carry an unbounded `JobOutcome.result`. A producer's smaller cap
    // keeps its existing byte contract; the deployment ceiling adds the
    // explicit marker because the producer never asked for that truncation.
    const producerLimit = event.job.outputLimitBytes
    const deploymentCeilingApplies = producerLimit === undefined || producerLimit > defaultOutputLimitBytes
    // The persisted snapshot is bounded before any budget is reserved, so an
    // unbounded label or kill reason cannot enlarge the event or eat the
    // payload budget; the registry keeps its raw values.
    const persistedSnapshot = snapshotOfJob(event.job)
    let persistedHeld = held
    let heldFacts: PersistedTruncationFacts | undefined
    if (held !== undefined && inline === undefined) {
      const heldLimit = effectiveOutputLimit(event.job.id, producerLimit)
      const heldTextLimit = deploymentCeilingApplies
        ? Math.max(1, heldLimit - snapshotReserve(heldLimit, persistedSnapshot))
        : heldLimit
      // A lossy ring already dropped bytes this read never saw: its cumulative
      // total is reported separately so the cap marker keeps describing only
      // the payload this layer bounded.
      const lossyProduced = preview?.lossy === true ? preview.job.output.total : undefined
      if (deploymentCeilingApplies) {
        const bounded = boundPersistedOutput(held, heldTextLimit,
          preview?.job.output.spillPaths === undefined ? undefined : { spillPaths: preview.job.output.spillPaths })
        persistedHeld = bounded.text
        // The accounting comes from the bounder itself: `keptBytes` excludes
        // the marker, so the persisted text length would overstate what survived.
        heldFacts = truncationFactsOf(bounded.originalBytes, bounded.keptBytes, lossyProduced)
      } else {
        // The producer's raw-byte contract first, then the deployment's
        // encoded ceiling: escaping can multiply the stored bytes even when
        // the producer cap is small.
        persistedHeld = clampEncoded(
          retainTail(held, heldTextLimit),
          Math.max(1, defaultOutputLimitBytes - snapshotReserve(defaultOutputLimitBytes, persistedSnapshot)),
        )
        // A smaller producer cap truncates inside `previewRead`; the ring's
        // reported total is the produced size the read started from.
        // Neither path adds a marker, so the retained suffix length is the
        // kept byte count and cannot overstate what survived.
        const heldOriginal = preview?.job.output.total ?? encoder.encode(held).byteLength
        heldFacts = truncationFactsOf(heldOriginal, encoder.encode(persistedHeld).byteLength, lossyProduced)
      }
    }
    const message = createUserMessage({
      content: [{
        type: 'text',
        text: inline ?? fitCompletionNotice(event.job),
      }],
      source: {
        kind: 'tool-jobs',
        form: 'notice',
        summary: completionSummary(event.job),
        jobId: event.job.id,
      },
    })
    const intendedMode = chooseDeliveryMode(owner)
    // Append the durable whole-post-state pending intent synchronously before
    // any await so a flush right after settlement sees both `job/settled` and
    // the intent together.
    owner.session.append('job/callback', {
      jobId: event.job.id,
      owner: event.job.owner,
      status: 'pending',
      message,
      deliveryMode: intendedMode,
      inline: inline !== undefined,
      job: persistedSnapshot,
      ...(persistedHeld === undefined
        ? {}
        : {
          held: persistedHeld,
          ...(heldFacts === undefined ? {} : { truncation: heldFacts }),
        }),
      ...(event.job.outputLimitBytes === undefined ? {} : { outputLimitBytes: event.job.outputLimitBytes }),
      createdAt: Date.now(),
    })
    // Only advance the cursor after the output is in the durable intent. If
    // advancing fails, withdraw that intent so a later read cannot double it.
    if (preview !== undefined) {
      try {
        ctx.jobs.read(event.job.id, event.job.owner)
      } catch (error: unknown) {
        owner.session.append('job/callback', {
          jobId: event.job.id, owner: event.job.owner, status: 'canceled', messageId: message.id,
          reason: 'aborted', canceledAt: Date.now(),
        })
        throw error
      }
    }
    void ctx.jobs.runAgentDeliveryTransaction(owner, async () => {
      await processCallbackEntry(owner, event.job.id)
    }).catch((error: unknown) => {
      ctx.logger.warn(`tool-jobs: completion delivery failed for job "${event.job.id}": ${String(error)}`)
    })
  }

  const prepareSettlement = (event: SettledEvent): void => {
    if (killedByModel.has(event.job.id) || event.awaited) return
    if (releasedReads.has(event.job.id)) suppressedSettlements.set(event.job.id, event)
    // This synchronous append precedes job/settled on registries that expose
    // beforeSettled. Processing waits while a released read still owns output.
    deliverSettlement(event)
  }
  const withdrawRemoved = (owner: Agent, jobId: JobId): boolean => {
    const entry = callbacksProjection.stateOf(owner.session).callbacks[jobId]
    if (entry === undefined || (entry.consumed && entry.held === undefined)) return false
    if (entry.status === 'canceled') {
      if (entry.reason === 'removed' && isMessageInInbox(callbacksProjection.stateOf(owner.session), entry.messageId)) {
        owner.inbox.remove(entry.messageId)
      }
      return false
    }
    // Record the withdrawal first: an append failure must leave the notice
    // intact. Recovery removes a stale inbox copy if a later remove fails.
    owner.session.append('job/callback', {
      jobId, owner: entry.owner, status: 'canceled', messageId: entry.messageId,
      reason: 'removed', canceledAt: Date.now(),
    })
    if (!entry.consumed) owner.inbox.remove(entry.messageId)
    return true
  }
  ctx.effect(() => ctx.jobs.onCallbackRemovalCheck((owner, id) =>
    isCurrentOwner(owner) && callbacksProjection.stateOf(owner.session).callbacks[id] !== undefined))
  ctx.effect(() => ctx.jobs.onDurableRemovalPrepare((owner, id) => {
    if (!isCurrentOwner(owner)) return false
    withdrawRemoved(owner, id)
    return true
  }))
  const events = ctx.jobs.events
  const preparesBeforeJournal = events.beforeSettled !== undefined
  events.beforeSettled?.({ owners: 'scope' }, prepareSettlement)
  events.subscribe({ owners: 'scope' }, (event) => {
    if (event.type === 'removed') {
      killedByModel.delete(event.job.id)
      suppressedSettlements.delete(event.job.id)
      if (event.job.owner !== undefined) {
        const owner = ctx.get('agents')?.get(event.job.owner)
        if (owner !== undefined) {
          if (withdrawRemoved(owner, event.job.id)) void flushOwner(owner, event.job.id)
        }
      }
      return
    }
    if (event.type === 'stop-unconfirmed') {
      deliverSettlement(event)
      return
    }
    if (event.type !== 'settled') return
    if (!preparesBeforeJournal) prepareSettlement(event)
    queueMicrotask(() => { killedByModel.delete(event.job.id) })
  })

  ctx.tools.register(defineTool({
    name: 'job_output',
    environment: 'independent',
    description: 'Read a background job: output since the previous read for stream jobs, or the result of a finished final-output job.',
    // A timed-out wait returns job state rather than a TOOL_TIMEOUT error, so
    // this tool owns its deadline instead of using ToolDefinition.timeoutMs.
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by the tool that started the background work.' },
      wait: { type: 'boolean', description: 'Block until the job finishes or the timeout expires; a timed-out wait leaves the job running. Defaults to false.' },
      timeout_ms: { type: 'number', description: 'Max wait in milliseconds with wait: true. Defaults to and is capped by configuration.' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
          truncation: {
            type: 'object',
            additionalProperties: false,
            properties: {
              originalBytes: { type: 'integer', required: true },
              keptBytes: { type: 'integer', required: true },
              omittedBytes: { type: 'integer', required: true },
              producedBytes: { type: 'integer' },
            },
          },
        },
      },
      render: (_args, value) => {
        const body = value.text.length > 0 ? value.text : '(no new output)'
        const separator = body.endsWith('\n') ? '' : '\n'
        return [{ type: 'text', text: `${body}${separator}${statusLine(value.job)}` }]
      },
    },
    async execute(args, exec) {
      const id = validateJobId(args.job_id)
      if (args.timeout_ms !== undefined && (!Number.isFinite(args.timeout_ms) || args.timeout_ms <= 0)) {
        throw new ToolArgsError([`invalid timeout_ms: expected a positive number of milliseconds, got ${JSON.stringify(args.timeout_ms)}`])
      }
      const jobs = ctx.jobs
      const agent = exec.agent
      const entryAtStart = agent === undefined ? undefined : callbacksProjection.stateOf(agent.session).callbacks[id]
      const restored = agent !== undefined && entryAtStart?.owner === agent.id && entryAtStart.status !== 'canceled'
        && (entryAtStart.collection !== undefined || (entryAtStart.held !== undefined && entryAtStart.job !== undefined
          && !(entryAtStart.inline === true && entryAtStart.consumed)))
        && !jobs.list(agent.id).some(job => job.id === id)
        ? entryAtStart : undefined
      // A wait this execution ends on next-step input claims the read that
      // follows it: the claim stays open until that read commits, so a
      // settlement landing first is delivered by the result, not a notice.
      // The registry keeps its own abort semantics; this tool's input
      // controller only ends the wait early, and the catch below reads the
      // reason from the caller's signals.
      let endReleasedRead: (() => void) | undefined
      let releasedBy: string | undefined
      try {
        if (args.wait === true && restored === undefined) {
          const input = new AbortController()
          // FIXME: this treats an inbox insertion whose source is `user` as a
          // user steer, but the source only says who authored the message: hooks,
          // subagents, and future hosts also deliver current-step input, and a
          // plugin may label its own context as `user`. The decision to stop
          // waiting belongs to the operation that delivered the input, not to
          // this consumer; a shared steer signal (a broadcast or AbortSignal
          // raised by the user-input entry points) should let waiters subscribe
          // and decide locally instead. Tracked in #5965.
          const checkInput = (): void => {
            // Only a user-authored message releases the wait. Other current-step
            // inputs — completion notices and injected context — stay queued for
            // the next step instead of interrupting a wait the user did not.
            if (agent === undefined || !agent.inbox.nextStep.some(message => message.source.kind === 'user')) return
            if (endReleasedRead === undefined) {
              endReleasedRead = beginReleasedRead(id)
              releasedBy = 'user steered'
            }
            input.abort()
          }
          // Subscribe before reading pending input; each parallel wait owns its
          // listener. The notification follows the durable insertion commit.
          // FIXME: only this wait stops on the signal. Other blocking waits
          // (`wait_agent`, future subagent waits) keep waiting for the same
          // input and need the shared steer signal rather than their own copy of
          // this release logic. Tracked in #5965.
          const unsubscribe = agent === undefined ? () => {} : ctx.on('agent/inbox/inserted', ({ agent: subject }) => {
            if (subject === agent) checkInput()
          })
          try {
            checkInput()
            await jobs.wait(id, Math.min(args.timeout_ms ?? waitDefault, waitCap), agent?.id, AbortSignal.any([exec.signal, input.signal]))
          } catch (error) {
            // The registry reports every abort as a cancellation. A wait this
            // tool released with its own input controller ends the same way,
            // so the abort reason is read from the caller's own signal here.
            if (!input.signal.aborted) throw error
            // An input released this wait, so the read below carries the
            // current state; a cancellation leaves no consumer for that read,
            // and the claim's release delivers the settlement it withheld.
            if (exec.signal.aborted) {
              const aborted = new Error('wait aborted')
              aborted.name = 'AbortError'
              throw aborted
            }
          } finally {
            unsubscribe()
          }
        }
        const collect = async () => {
          const entry = agent === undefined ? undefined : callbacksProjection.stateOf(agent.session).callbacks[id]
          const eligible = agent !== undefined && entry !== undefined && entry.owner === agent.id
            && !hasAgentJob(collectedInProcess, agent, id)
            && ((entry.status === 'pending' && !entry.consumed)
              || (entry.status === 'delivered' && !entry.consumed)
              || (entry.status !== 'canceled' && entry.held !== undefined
                && (entry.inline !== true || (entry.status === 'delivered' && !entry.consumed)))
              || entry.collection !== undefined)
          const unconfirmedLive = entry?.job?.status === 'stopping'
            && jobs.list(agent?.id).some(job => job.id === id && (job.status === 'running' || job.status === 'stopping'))
          if (eligible && !unconfirmedLive) {
            const live = jobs.list(agent.id).some(job => job.id === id)
            const preview = live ? jobs.previewRead(id, agent.id) : undefined
            if (live && preview === undefined) throw new Error(`job ${id}: registry cannot preview output safely`)
            if (preview !== undefined && (preview.job.status === 'running' || preview.job.status === 'stopping')) {
              throw new Error(`job ${id}: callback collection requires a terminal preview`)
            }
            const initial = preview !== undefined && !hasAgentJob(consumedCollections, agent, id)
              ? { text: `${entry.held ?? ''}${readBody(preview).text}`, job: readBody(preview).job }
              : entry.collection ?? (entry.job === undefined ? undefined : { text: entry.held ?? '', job: entry.job })
            if (initial === undefined) throw new Error(`job ${id}: output is unavailable after restart`)
            const producerLimit = entry.outputLimitBytes ?? jobs.list(agent.id).find(job => job.id === id)?.outputLimitBytes
            const limit = effectiveOutputLimit(id, producerLimit)
            // Keep at most what a capped producer allows in the durable retry
            // payload. When the deployment ceiling is what bounds the read, the
            // marker says so and reserves the status line the tool result adds,
            // so one `job_output` result stays inside the configured bound.
            const deploymentCeilingApplies = producerLimit === undefined || producerLimit > defaultOutputLimitBytes
            // The snapshot is bounded before the reserve is taken, so a huge
            // kill reason cannot shrink the payload budget or the marker.
            const snapshot = boundedSnapshot(initial.job)
            const boundedCollection = deploymentCeilingApplies
              ? boundPersistedOutput(initial.text,
                Math.max(1, limit - snapshotReserve(limit, snapshot)),
                preview?.job.output.spillPaths === undefined ? undefined : { spillPaths: preview.job.output.spillPaths })
              : undefined
            const collectionText = boundedCollection?.text ?? clampEncoded(
              retainTail(initial.text, limit),
              Math.max(1, defaultOutputLimitBytes - snapshotReserve(defaultOutputLimitBytes, snapshot)),
            )
            // A durable collection or held read already carries the original
            // accounting; recomputing it from the bounded text would understate
            // the loss on a cold reopen.
            const durableFacts = entry.collection?.truncation ?? entry.truncation
            const lossyProduced = preview?.lossy === true ? preview.job.output.total : undefined
            const collectionFacts = (boundedCollection !== undefined
              ? truncationFactsOf(
                boundedCollection.originalBytes,
                boundedCollection.keptBytes,
                lossyProduced,
              )
              // A smaller producer cap truncates inside the registry read; the
              // ring total is the produced size, and the retained text excludes
              // any marker because this path does not add one.
              : truncationFactsOf(
                preview?.job.output.total ?? encoder.encode(initial.text).byteLength,
                encoder.encode(collectionText).byteLength,
                lossyProduced,
              )) ?? durableFacts
            markAgentJob(pendingCollections, agent, id)
            try {
              agent.session.append('job/callback-collection', {
                jobId: id, owner: entry.owner, messageId: entry.messageId,
                callId: exec.callId, text: collectionText, job: snapshot,
                ...(collectionFacts === undefined ? {} : { truncation: collectionFacts }),
              })
              if (!await flushOwner(agent, id)) {
                throw new Error(`job ${id}: could not persist output collection; do not treat this read as delivered`)
              }
              if (live && !hasAgentJob(consumedCollections, agent, id)) {
                if (preview === undefined || !jobs.commitPreviewRead(id, preview, agent.id)) {
                  throw new Error(`job ${id}: output changed before collection committed; retry the read`)
                }
                markAgentJob(consumedCollections, agent, id)
              }
              if (!entry.consumed) ctx.get('agents')?.get(entry.owner)?.inbox.remove(entry.messageId)
              if (snapshot.status !== 'running' && snapshot.status !== 'stopping') suppressedSettlements.delete(id)
              markAgentJob(collectedInProcess, agent, id)
              return {
                text: collectionText,
                job: snapshot,
                ...(collectionFacts === undefined ? {} : { truncation: collectionFacts }),
              }
            } finally {
              pendingCollections.get(agent)?.delete(id)
            }
          }
          const body = readBody(jobs.read(id, agent?.id))
          if (body.job.status !== 'running' && body.job.status !== 'stopping') suppressedSettlements.delete(id)
          return body
        }
        const body = agent === undefined ? await collect() : await jobs.runAgentDeliveryTransaction(agent, collect)
        if (releasedBy !== undefined && (body.job.status === 'running' || body.job.status === 'stopping')) {
          body.job.detail = body.job.detail === undefined ? releasedBy : `${body.job.detail}; ${releasedBy}`
        }
        return body
      } finally {
        endReleasedRead?.()
      }
    },
    presentCall: args => presentJobCall(`Read output from background job ${args.job_id}`, 'read', args.job_id),
  }))

  ctx.tools.register(defineTool({
    name: 'job_list',
    environment: 'independent',
    description: 'List your background jobs (running and finished) with their ids, kinds, and statuses.',
    parameters: {},
    // Listing reads a status snapshot and consumes no output cursor or completion notice.
    isConcurrencySafe: () => true,
    // Labels stay readable at their raw length until this bound applies: the
    // listing is bounded with an explicit marker instead of relying on the
    // spill policy a custom composition may not install.
    finalizeContent: (exec, result) => {
      const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec, defaultOutputLimitBytes)
      outputLimits.delete(exec)
      return boundRenderedBlocks(result.content, maxBytes, defaultOutputLimitBytes)
    },
    output: {
      schema: { type: 'array', items: PUBLIC_JOB_SCHEMA },
      render: (_args, jobs) => [{
        type: 'text',
        text: jobs.length === 0
          ? '(no background jobs)'
          : jobs.map(t => `${t.id} [${t.kind}] ${t.status} — ${t.label}`).join('\n'),
      }],
    },
    execute(_args, exec) {
      const jobs = ctx.jobs.list(exec.agent?.id)
      return Promise.resolve(jobs.map(publicJob))
    },
    presentCall: () => presentJobCall('List background jobs', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'job_kill',
    environment: 'independent',
    description: 'Request cancellation of a running background job.',
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by the tool that started the background work.' },
      reason: { type: 'string', description: 'Optional short reason, recorded in the log and forwarded to the job.' },
    },
    finalizeContent: finalizeJobContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcome: {
            type: 'string',
            required: true,
            enum: ['cancellation-requested', 'already-finished'],
          },
          job: { ...PUBLIC_JOB_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.outcome === 'already-finished'
          ? `job ${value.job.id} had already finished ${statusLine(value.job)}`
          : `requested cancellation of job ${value.job.id}`,
      }],
    },
    execute(args, exec) {
      const id = validateJobId(args.job_id)
      const jobs = ctx.jobs
      // Reserve suppression before invoking a producer that may settle synchronously.
      killedByModel.add(id)
      let result: 'requested' | 'already-finished'
      try {
        result = jobs.kill(id, exec.agent?.id, args.reason)
      } catch (error: unknown) {
        killedByModel.delete(id)
        throw error
      }
      if (result !== 'requested') killedByModel.delete(id)
      // A projection describes current state without consuming pending output.
      const job = publicJob(jobs.get(id, exec.agent?.id))
      return Promise.resolve({
        outcome: result === 'already-finished' ? 'already-finished' as const : 'cancellation-requested' as const,
        job,
      })
    },
    presentCall: args => presentJobCall(`Kill background job ${args.job_id}`, 'execute', args.job_id),
  }))
}
