/**
 * Model-facing rendering of registry reads: the consuming delta as the
 * shell tools have always shown it (stdout, then one marked stderr section),
 * the `[status: …]` line, and the public job projection the tool schemas
 * expose.
 * @module @deepseek-ai/dsh-tool-jobs/render
 */

import type { JobChunk, JobExecutionTimeout, JobView } from '@deepseek-ai/dsh-jobs/view'

/** Job state safe for model-authored programs; ownership and offsets are omitted. */
export interface PublicJobSnapshot {
  id: string
  kind: string
  label: string
  status: JobView['status']
  /** The live progress line while running, the terminal reason once settled. */
  detail?: string
  /** Total execution expiry and resource-release confirmation. */
  executionTimeout?: JobExecutionTimeout
  startedAt: number
  finishedAt?: number
}

/**
 * The one-line qualifier the model reads beside a status: live progress while
 * the job runs, the terminal reason once it settled.
 * @param job - the job projection.
 * @returns the qualifier, or undefined when the job carries neither.
 */
export function jobDetail(job: Pick<JobView, 'progress' | 'detail'>): string | undefined {
  return job.progress ?? job.detail
}

/**
 * Remove ownership, offsets, and limits from a registry projection.
 * @param job - the registry projection.
 * @returns the model-safe projection.
 */
export function publicJob(job: JobView): PublicJobSnapshot {
  const detail = jobDetail(job)
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...detail !== undefined ? { detail } : {},
    ...job.executionTimeout === undefined ? {} : { executionTimeout: { ...job.executionTimeout } },
    startedAt: job.startedAt,
    ...job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {},
  }
}

/**
 * Render generic status with optional detail.
 * @param snapshot - job state to render.
 * @returns a bracketed status line.
 */
export function statusLine(snapshot: Pick<PublicJobSnapshot, 'status' | 'detail' | 'executionTimeout'>): string {
  const fields: string[] = [snapshot.status]
  if (snapshot.detail !== undefined) fields.push(snapshot.detail)
  if (snapshot.executionTimeout !== undefined) {
    fields.push(`total execution wall-clock limit: ${snapshot.executionTimeout.timeoutMs}ms expired`,
      snapshot.executionTimeout.stopConfirmed ? 'execution resources released' : 'stop unconfirmed; work may still run')
  }
  return `[status: ${fields.join(', ')}]`
}

/**
 * Render one consuming read for the model: stdout and unlabeled chunks in
 * order, then every stderr chunk in one `[stderr]` section, exactly as the
 * shell tools render a foreground result. `log` chunks are producer
 * narration for observers and never reach the model. Lost bytes — the cursor
 * fell behind the ring's retention, or a model-visible chunk carries a
 * producer-side gap — end the read with the shell tools' dropped-output
 * notice, naming the spill files the job's sources keep.
 * @param chunks - the chunks since the model cursor, in offset order.
 * @param lossy - whether bytes before `chunks` were evicted unread.
 * @param spillPaths - the complete-stream files the job currently advertises (`JobView.output.spillPaths`).
 * @returns the delta text, possibly empty.
 */
export function renderModelDelta(chunks: readonly JobChunk[], lossy: boolean, spillPaths: readonly string[]): string {
  const visible = chunks.filter(chunk => chunk.channel !== 'log')
  const out = visible.filter(chunk => chunk.channel !== 'stderr').map(chunk => chunk.text).join('')
  const err = visible.filter(chunk => chunk.channel === 'stderr').map(chunk => chunk.text).join('')
  const separator = out.length > 0 && !out.endsWith('\n') ? '\n' : ''
  const body = out + (err.length > 0 ? `${separator}[stderr]\n${err}` : '')
  if (!lossy && !visible.some(chunk => chunk.gapBefore === true)) return body
  const notice = `[some output was dropped from memory; full output: ${spillPaths.length > 0 ? spillPaths.join(', ') : '(unavailable)'}]`
  return `${body}${body.length > 0 && !body.endsWith('\n') ? '\n' : ''}${notice}`
}
