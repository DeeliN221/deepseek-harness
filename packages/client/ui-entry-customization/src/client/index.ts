/** Plugin discovery and Creator rows for the sidebar's More menu. */
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { EntryMenuContent, type EntryMenuInjected } from './EntryMenuContent.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** More menu rows: plugin discovery and the Creator draft prompt. */
    entryCustomization: keyof typeof en
  }
}

/** Services used by the menu rows' footer actions; the optional `pluginNavigation` shows the discovery row while present. */
export const inject = ['slots', 'locale', 'uiWorkspace']

/**
 * Register the plugin discovery rows into the left sidebar's More menu.
 * @param ctx - Browser context with slot, locale, and Workspace services, and the optional plugin navigation.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register('entryCustomization', { en, zh, ja, es, fr, de, ru, pt }))
  const t = ctx.locale.bind('entryCustomization')
  // The Plugins page provides its navigation only while the current Peer may use it.
  const pluginNavigation = createSnapshotStore(false)
  ctx.inject(['pluginNavigation'], (scope: Context) => {
    scope.effect(() => {
      pluginNavigation.set(true)
      return () => { pluginNavigation.set(false) }
    }, 'entry-customization: plugin navigation presence')
  })
  const injected: EntryMenuInjected = {
    hooks: { pluginNavigation },
    browsePlugins: () => {
      ctx.get('productAnalytics')?.track('more_menu_item_click', { region: 'sidebar', action: 'browse_plugins' })
      ctx.get('pluginNavigation')?.openList()
    },
    createPlugin: () => {
      ctx.get('productAnalytics')?.track('more_menu_item_click', { region: 'sidebar', action: 'create_plugin' })
      ctx.uiWorkspace.startSession(undefined, {
        agentPreset: 'cordis', prompt: t('createPrompt.sidebar'), whenDraftExists: 'append',
      })
    },
  }
  ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
    name: 'sidebar.panellist.actions', id: 'entry-customization', locale: 'entryCustomization',
    inject: () => injected,
  }, EntryMenuContent))
}
