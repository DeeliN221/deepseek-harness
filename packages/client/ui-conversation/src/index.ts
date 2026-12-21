/** Browser conversation preferences. */
import type {} from '@deepseek-ai/dsh-settings'

import type { Volatile, Context } from '@deepseek-ai/cordis'
import type { ViewTabSelection } from './submission-settings.ts'
import z from '@deepseek-ai/schemastery'
import type { ConversationConfig } from './types.ts'
import { dispatchProjection } from './host/async-dispatch.ts'
import { BUSY_ENTER_FIELD, VIEW_TABS_FIELD } from './submission-settings.ts'

import { ConversationSettingsFields } from './submission-settings.ts'

export {
  BUSY_ENTER_BEHAVIORS, BUSY_ENTER_FIELD, CONVERSATION_SETTINGS_NAMESPACE, DEFAULT_VIEW_TAB_SELECTION,
  DEFAULT_BUSY_ENTER_BEHAVIOR, VIEW_TABS_FIELD, type BusyEnterBehavior, type ConversationSettings,
  type ViewTabSelection,
} from './submission-settings.ts'

/** Live preferences; the browser receives every field through its synced Config. */
export type Config = ConversationConfig & {
  /** Ordered View ids; ids not listed follow in registration order. */
  viewTabs: Volatile<ViewTabSelection>
}

/** Live preferences projected to the browser. */
export const Config = z.object({
  [BUSY_ENTER_FIELD]: ConversationSettingsFields[BUSY_ENTER_FIELD].volatile(),
  maxConcurrentFileUploads: z.natural().min(1).default(2).volatile(),
  [VIEW_TABS_FIELD]: ConversationSettingsFields[VIEW_TABS_FIELD].volatile(),
})

/**
 * Register browser conversation preferences and the read-only historical dispatch projection.
 * @param ctx - Plugin context for optional settings and Session projections.
 */
export function apply(ctx: Context): void {
  ctx.inject(['sessionProjections'], async (child) => {
    await child.sessionProjections.register(dispatchProjection)
  })
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
}
