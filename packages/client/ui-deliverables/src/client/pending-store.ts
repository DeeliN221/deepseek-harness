/** Reads the Session's accumulated un-reviewed changes and performs the file-level accepts, restores, and undo beside them. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  isPendingRestoreOutcome, pendingAcceptUrl, pendingAcknowledgeUrl, pendingChangesOf, pendingChangesUrl, pendingRestoreUrl, pendingUndoUrl,
  type PendingChanges, type PendingRestoreOutcome,
} from '../changes.ts'
import { HostReadStore } from './host-read-store.ts'

/** A pending list, `'missing'` once the Host serves none, or `'loading'` while the request runs. */
export type PendingState = PendingChanges | 'missing' | 'loading'

/** One read of each Session's pending list; every action reads again so the list shows the result. */
export class PendingStore extends HostReadStore<PendingState> {
  constructor() {
    super({
      loading: 'loading',
      failed: 'missing',
      // An action changes the list, so a later request replaces a standing answer.
      retryable: () => true,
      decode: async (response) => {
        if (!response.ok) return 'missing'
        const value: unknown = await response.json()
        return pendingChangesOf(value) ?? 'missing'
      },
    })
  }

  /**
   * Read one Session's accumulated list.
   * @param sessionId - the Session to read.
   * @returns after the state is published.
   */
  load(sessionId: SessionId): Promise<void> {
    return this.loadUrl(pendingChangesUrl(sessionId))
  }

  /**
   * Accept named files, or every pending file, without touching them.
   * @param sessionId - the Session to accept in.
   * @param paths - display paths to accept, or every pending file when omitted.
   * @returns the number of files that left the list.
   * @throws when the Host refuses the request.
   */
  async accept(sessionId: SessionId, paths?: readonly string[]): Promise<number> {
    const response = await fetch(pendingAcceptUrl(sessionId, paths), { method: 'POST' })
    if (!response.ok) throw new Error(`pending accept failed: ${response.status}`)
    const body: unknown = await response.json()
    const accepted = typeof body === 'object' && body !== null && 'accepted' in body ? body.accepted : undefined
    return typeof accepted === 'number' ? accepted : 0
  }

  /**
   * Write pending files' turn-start content back, or every pending file.
   * @param sessionId - the Session to restore in.
   * @param indexes - indexes in the pending list, or every file when omitted.
   * @returns what each selected file's restore did.
   * @throws when the Host refuses the request.
   */
  async revert(sessionId: SessionId, indexes?: readonly number[]): Promise<PendingRestoreOutcome> {
    return this.outcomeOf(await fetch(pendingRestoreUrl(sessionId, indexes), { method: 'POST' }), 'restore')
  }

  /**
   * Undo the last restore, putting back the content that restore replaced.
   * @param sessionId - the Session to undo in.
   * @returns what each file's undo did, in the restore's outcome shape.
   * @throws when the Host refuses the request or keeps no undo.
   */
  async undo(sessionId: SessionId): Promise<PendingRestoreOutcome> {
    return this.outcomeOf(await fetch(pendingUndoUrl(sessionId), { method: 'POST' }), 'undo')
  }

  /**
   * Mark every recorded turn reviewed.
   * @param sessionId - the Session to acknowledge.
   * @returns whether some turn was still un-acknowledged.
   * @throws when the Host refuses the request.
   */
  async acknowledge(sessionId: SessionId): Promise<boolean> {
    const response = await fetch(pendingAcknowledgeUrl(sessionId), { method: 'POST' })
    if (!response.ok) throw new Error(`pending acknowledge failed: ${response.status}`)
    const body: unknown = await response.json()
    const acknowledged = typeof body === 'object' && body !== null && 'acknowledged' in body ? body.acknowledged : undefined
    return acknowledged === true
  }

  /** Read one restore-shaped answer, naming the route in the failures it reports. */
  private async outcomeOf(response: Response, route: 'restore' | 'undo'): Promise<PendingRestoreOutcome> {
    if (!response.ok) throw new Error(`pending ${route} failed: ${response.status}`)
    const value: unknown = await response.json()
    if (!isPendingRestoreOutcome(value)) throw new Error(`pending ${route} response is malformed`)
    return value
  }
}
