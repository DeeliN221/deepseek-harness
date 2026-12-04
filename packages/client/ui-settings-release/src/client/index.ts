/** Browser half of the release settings row. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { ReleaseRow } from './ReleaseRow.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Release position copy. */
    'settings.release': keyof typeof en
  }
}

/** Services used by the browser companion. */
export const inject = ['slots', 'locale']

/**
 * Register the release row into the general settings page.
 * @param ctx - browser plugin context.
 */
export function apply(ctx: Context): void {
  const locale = 'settings.release'
  ctx.effect(() => ctx.locale.register(locale, { en, zh, ja, es, fr, de, ru, pt }))
  ctx.slots.inject('settings.general.item', () =>
    ctx.slots.register({ name: 'settings.general.item', id: 'release-position', order: 95, locale }, ReleaseRow))
}
