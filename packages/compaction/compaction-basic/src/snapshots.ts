/**
 * Retire superseded session facts while keeping each publication in the log.
 * @module @deepseek-ai/dsh-compaction-basic/snapshots
 */
import { z } from 'zod'
import { createDeveloperMessage } from '@deepseek-ai/dsh-llm'
import { isReplacementSurfaceEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEventInput } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'snapshot-prune': { kind: 'snapshot-prune' }
  }
}

const snapshots = z.array(z.object({
  kind: z.enum(['runtime-context', 'skill-catalog']),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform(SessionSeq),
  tokens: z.number().int().nonnegative(),
}).strict())

type Snapshots = z.infer<typeof snapshots>

/** Track just the prices and positions of these two complete, replaceable publications. */
export const snapshotProjection = {
  key: 'compactionSnapshots',
  stateVersion: 1,
  stateSchema: snapshots,
  init: (): Snapshots => [],
  apply: (state, event) => {
    let retained = state
    if (isReplacementSurfaceEvent(event) && state.length > 0) {
      const remaining = state.filter(item => !event.sourceEventSeqs?.includes(item.seq))
      if (remaining.length !== state.length) retained = remaining
    }
    if (event.type !== 'user/message') return retained
    const kind: string = event.data.source.kind
    if (kind !== 'runtime-context' && kind !== 'skill-catalog') return retained
    return [...retained, { kind, seq: event.seq, tokens: estimateMessage(event.data) }]
  },
} satisfies ProjectionDefinition<'compactionSnapshots', Snapshots>

/**
 * Keep the newest publication in its original position. A zero-content
 * replacement contributes no model message and retires its exact token price.
 * @param session - Session whose accepted inputs are about to reach the model.
 * @param retained - publications in commit order, including restored history.
 * @param turn - open turn recording the replacements.
 * @param step - step making this attempt.
 */
export function pruneSnapshots(session: Session, retained: Snapshots, turn: number, step: number): void {
  if (retained.length < 2) return
  const newest = new Set<string>()
  const batch: SessionEventInput[] = []
  for (const { kind, seq, tokens } of retained.toReversed()) {
    if (!newest.has(kind)) {
      newest.add(kind)
      continue
    }
    batch.push(['compaction/prune', {
      shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: tokens,
    }], ['developer/message', {
      turn, step, message: createDeveloperMessage({ source: { kind: 'snapshot-prune' }, content: [] }),
    }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }])
  }
  if (batch.length > 0) session.append(batch)
}
