/** Fetch-once cache of the change summaries the Host serves for announced `workspace/changes` events. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { changesSummaryUrl, isChangesSummary, type ChangesSummary } from '../changes.ts'
import { decodeChanges, type ChangesReadError } from './changes-read.ts'
import { HostReadStore } from './host-read-store.ts'

/** A summary, a retryable failure, or an in-flight request. */
export type ChangesSummaryState = ChangesSummary | ChangesReadError | 'loading'

/** One browser plugin's summary reads, retained on success until the connection is replaced. */
export class ChangesSummaryStore extends HostReadStore<ChangesSummaryState> {
  constructor() {
    super({
      loading: 'loading',
      failed: 'network',
      retryable: state => typeof state === 'string' && state !== 'loading',
      decode: response => decodeChanges(response, isChangesSummary),
    })
  }

  /**
   * Read one summary or reuse the cached result.
   * @param sessionId - viewed Session.
   * @param seq - the announcing event's sequence.
   * @returns after the state is published.
   */
  load(sessionId: SessionId, seq: number): Promise<void> {
    return this.loadUrl(changesSummaryUrl(sessionId, seq))
  }
}
