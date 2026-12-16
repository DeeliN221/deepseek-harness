/** Cache of file comparisons shared by the turn card and review tab. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { changesDiffUrl, isChangesDiff, type ChangesDiff } from '../changes.ts'
import { decodeChanges, type ChangesReadError } from './changes-read.ts'
import { HostReadStore } from './host-read-store.ts'

/** A comparison, a retryable failure, or an in-flight request. */
export type ChangesDiffState = ChangesDiff | ChangesReadError | 'loading'

/** Each file can be retried independently while its comparison is unavailable. */
export class ChangesDiffStore extends HostReadStore<ChangesDiffState> {
  constructor() {
    super({
      loading: 'loading',
      failed: 'network',
      retryable: state => typeof state === 'string' ? state !== 'loading' : state.kind === 'unavailable',
      decode: response => decodeChanges(response, isChangesDiff),
    })
  }

  /**
   * Read one comparison or reuse the cached text, binary or size result.
   * @param sessionId - viewed Session.
   * @param seq - the announcing event's sequence.
   * @param index - the file's index in the summary.
   * @returns after the state is published.
   */
  load(sessionId: SessionId, seq: number, index: number): Promise<void> {
    return this.loadUrl(changesDiffUrl(sessionId, seq, index))
  }
}
