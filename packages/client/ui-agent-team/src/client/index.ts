/** Browser entry registering the task-board activity source and historical command receipts. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { registerAgentTeamUi } from './mount.ts'

export { inject } from './mount.ts'
export type { TeamKey } from './locales.ts'

/**
 * Register the task-board locale dictionaries, command receipts, and shared-tasks activity source on the Client Context.
 * @param ctx - Client Context with the declared `inject` services available.
 */
export function apply(ctx: ClientContext): void {
  registerAgentTeamUi(ctx)
}
