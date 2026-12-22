/** Follow the Host project task ledger into a Client snapshot while the projectTasks Remote namespace is available. */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { RemoteStreamCarrierFailure } from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-tool-session-control/remote'
import type { ProjectTaskLedgerView } from '@deepseek-ai/dsh-tool-session-control/types'

/** Where followed ledger views are published. */
export interface TaskLedgerTarget {
  /** Replace the current complete ledger view. */
  readonly set: (view: ProjectTaskLedgerView) => void
}

/**
 * Open the project task ledger stream once its Remote namespace exists and
 * publish every complete view into `target`. The stream follows the
 * connection's own carrier retries; a Host without the ledger service ends
 * the stream and leaves the empty view in place.
 * @param ctx - Client context carrying the Remote namespace.
 * @param target - snapshot target receiving each complete view.
 * @returns nothing; the effect on `ctx` owns the stream lifetime.
 */
export function followTaskLedger(ctx: ClientContext, target: TaskLedgerTarget): void {
  ctx.inject(['remote', 'remote.projectTasks'], (scope) => {
    scope.effect(() => {
      let closed = false
      const stream = scope.remote.$stream<ProjectTaskLedgerView>({
        name: 'Project task ledger',
        open: signal => scope.remote.projectTasks.watch(signal),
        ended: (): RemoteStreamCarrierFailure => Object.assign(
          new Error('project task ledger stream ended'), { code: 'gateway/carrier-lost' as const },
        ),
      })
      void (async () => {
        try {
          for await (const frame of stream) {
            if (closed) break
            target.set(frame.value)
            frame.accept()
          }
        } catch (error) {
          if (!closed) scope.logger.info('ui-session-panel: project task ledger stream stopped', error)
        }
      })()
      return () => {
        closed = true
        void stream.dispose()
      }
    }, 'ui-session-panel: project task ledger')
  })
}

/** Snapshot source type bound as the section's `useTaskLedger` hook. */
export type TaskLedgerSnapshot = ObservableSnapshot<ProjectTaskLedgerView>
