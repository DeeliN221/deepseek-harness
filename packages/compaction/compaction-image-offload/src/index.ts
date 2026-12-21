/**
 * Keep answered inputs as attachment references and recover oversized requests.
 * @module @deepseek-ai/dsh-compaction-image-offload
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction'
import type { RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { offloadAnsweredImages, offloadOldestImages } from './image-offload.ts'
import { imageOffloadProjection } from './projection.ts'

export const name = 'compaction-image-offload'
export const inject = ['agents', 'sessions']

/** HTTP 413 supplies no image budget. Retry once with only references. */
function recoveryCount(failure: LlmFailure): number | undefined {
  if (failure.code === 'HTTP_413' || failure.status === 413) return Infinity
  if (failure.code === IMAGE_OFFLOAD_REQUIRED_CODE) return failure.offloadImages
  return undefined
}

/**
 * Mount input retention and agent and summary recovery listeners.
 * @param ctx - the plugin context.
 */
export function apply(ctx: Context): void {
  ctx.sessions.registerMessageProjection(imageOffloadProjection)
  ctx.on('agent/pre-step', ({ agent, signal }, next) => {
    if (!signal.aborted) offloadAnsweredImages(agent.session)
    return next()
  }, { prepend: true })
  ctx.on('agent/request-error', ({ agent, failure, signal }, next): Promise<RequestErrorAction> => {
    const count = recoveryCount(failure)
    if (count === undefined || signal.aborted) return next()
    // A durable surface repair, not a provider retry: it spends no retry budget and logs no retry event.
    if (!offloadOldestImages(agent.session, agent.session.surface.nodes, count)) return next()
    return Promise.resolve<RequestErrorAction>({ kind: 'retry' })
  }, { prepend: true })
  ctx.on('compaction/summary-error', ({ session, sourceEventSeqs, error, signal }, next) => {
    if (!(error instanceof LlmError)) return next()
    const count = recoveryCount(error.failure)
    if (count === undefined) return next()
    signal?.throwIfAborted()
    if (!offloadOldestImages(session, sourceEventSeqs, count)) return next()
    return true
  })
}
