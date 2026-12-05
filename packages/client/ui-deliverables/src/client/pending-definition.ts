/**
 * What the `changes-pending` tab type IS: the Session's accumulated, un-reviewed
 * file changes, reviewed and accepted or reverted one file (or one directory) at
 * a time inside the right Sidebar. It is a page type — it claims no resource
 * address — because the pending list belongs to the Session itself rather than
 * to one turn's event.
 */
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type { NS } from './locales.ts'

/** The tab kind this package owns. */
export const PENDING_KIND = 'changes-pending'

/** This implementation's identity in the tab system, and the key its body registers under. */
export const PENDING_ID = '@deepseek-ai/dsh-client-ui-deliverables/pending'

/**
 * The pending type's registry definition.
 * @param t - namespace-bound translate, read fresh on every title call.
 * @returns the definition to register.
 */
export function pendingDefinition(t: TranslateNS<typeof NS>): SidebarRightTabDefinition {
  return {
    id: PENDING_ID,
    kind: PENDING_KIND,
    priority: 'builtin',
    title: () => t('pending.title'),
  }
}
