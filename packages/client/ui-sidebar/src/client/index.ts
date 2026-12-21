/** Registers the sidebar shell and global panel navigation. */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the Session root standard-props merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
// Type-only: pulls the settings slot declarations for the Pages section.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SidebarPanelMetadata, SidebarRootInjected, SidebarSectionInjected } from './contract/slots.ts'
import { createPanelPins } from './panel-pins.ts'
import { SETTINGS_PANEL_IDS } from './panel-order.ts'
import {
  SettingsPagesIcon, SettingsPagesSection, SETTINGS_PAGES_SECTION_ID,
  type SettingsPagesInjected,
} from './SettingsPagesSection.tsx'
import { HeaderLeadingControls } from './HeaderLeadingControls.tsx'
import { WorkspaceHeaderLeading, WorkspaceHeaderTrailing } from './WorkspaceHeaderControls.tsx'
// Plain (non-module) stylesheet: stable `.dshsn-*` hooks for the logo-row tools,
// the settings gear seat and the 工作区 / Bot Team tabs.
import './sidebar-nav.css'
import { SidebarRoot } from './SidebarRoot.tsx'
import { PanelIcon, PanelTrailing } from './PanelIcon.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type SidebarKey } from './locales.ts'

export type {
  SidebarBrandMarkOwnerProps, SidebarBrandNameOwnerProps, SidebarFooterActionOwnerProps,
  SidebarPanelActionEntry, SidebarPanelActionsOwnerProps, SidebarPanelIconOwnerProps, SidebarPanelMetadata,
  SidebarRootComponentProps, SidebarRootInjected, SidebarSectionOwnerProps, SidebarSessionActionOwnerProps,
  SidebarSettingsOwnerProps, SectionScroller, SidebarSectionHookContext, SidebarSectionInjected, UseSectionScroller,
} from './contract/slots.ts'
export type { SidebarKey } from './locales.ts'

/** The section occupant receives the scroller hook from each render's hookContext. */
const SIDEBAR_SECTION_INJECT: SidebarSectionInjected = {
  hooks: { sectionScroller: (_standard, { useSectionScroller }) => useSectionScroller },
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Sidebar controls and global panel copy. */
    sidebar: SidebarKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'sidebar'

interface WorkspaceNavigation {
  startSession(workspaceId?: Parameters<SidebarRootInjected['startSession']>[0]): void
}

/** Services required by the sidebar plugin. */
export const inject = ['slots', 'layout', 'uiWorkspace', 'locale', 'shortcuts']

/** Registers the sidebar shell and its service callbacks.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  const workspaceNavigation = ctx.get('uiWorkspace') as unknown as WorkspaceNavigation
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-sidebar: dictionaries')
  const t = ctx.locale.bind(NS)
  const panels = createSnapshotStore<readonly SidebarPanelMetadata[]>([])
  const syncPanels = (): void => {
    const next = ctx.slots.entriesOfSlot('sidebar.panellist').map(({ options }) => {
      // The list registration requires an id; StoredEntry erases the slot kind.
      const id = options.id as MainPanelId
      return { id, order: options.order ?? 0, label: resolveSlotLabel(options.label) ?? id }
    }).sort((a, b) => a.order - b.order)
    const previous = panels.getSnapshot()
    if (previous.length === next.length && previous.every((panel, index) => {
      const candidate = next[index] as SidebarPanelMetadata
      return panel.id === candidate.id && panel.order === candidate.order && panel.label === candidate.label
    })) return
    panels.set(next)
  }
  const settingsPagesInjected = (): SettingsPagesInjected => ({
    selectPanel: (id) => { ctx.layout.selectPanel(id) },
    hooks: { panels },
  })
  // The Settings dialog lists the panels moved out of the sidebar header; the
  // section exists only while at least one of those panels is registered.
  let disposePagesSection: (() => void) | undefined
  const syncPagesSection = (): void => {
    const hasPages = panels.getSnapshot().some(panel => SETTINGS_PANEL_IDS.includes(panel.id))
    if (hasPages) {
      if (disposePagesSection !== undefined) return
      disposePagesSection = ctx.slots.inject('settings.section', function* () {
        yield ctx.slots.register({
          name: 'settings.section',
          id: SETTINGS_PAGES_SECTION_ID,
          order: 30,
          label: () => t('pages.nav'),
          locale: NS,
          inject: settingsPagesInjected,
        }, SettingsPagesSection)
        yield ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SETTINGS_PAGES_SECTION_ID,
          order: 30,
        }, SettingsPagesIcon))
      })
    } else if (disposePagesSection !== undefined) {
      disposePagesSection()
      disposePagesSection = undefined
    }
  }
  ctx.effect(() => () => {
    disposePagesSection?.()
    disposePagesSection = undefined
  }, 'ui-sidebar: settings pages')
  const syncSidebarPanels = (): void => {
    syncPanels()
    syncPagesSection()
  }
  ctx.effect(() => ctx.slots.subscribe('sidebar.panellist', syncSidebarPanels), 'ui-sidebar: panel entries')
  ctx.effect(() => ctx.locale.subscribe(syncPanels), 'ui-sidebar: panel labels')
  const panelPins = createPanelPins()
  // 常驻工具行的设置/成就入口只在对应槽真有注册者时出现：快照直接由槽的
  // subscribe 驱动（注册/注销即时生效），不新增轮询。
  const seatOccupancy = (
    name: 'sidebar.settings' | 'sidebar.footer.action' | 'sidebar.workspaces' | 'sidebar.teams',
  ): ObservableSnapshot<boolean> => ({
    getSnapshot: () => ctx.slots.entriesOfSlot(name).length > 0,
    subscribe: (listener: () => void) => ctx.slots.subscribe(name, listener),
  })
  const settingsSeats = seatOccupancy('sidebar.settings')
  const teamSeats = seatOccupancy('sidebar.teams')
  const workspacesSeats = seatOccupancy('sidebar.workspaces')
  const entryActions = {
    getSnapshot: () => ctx.slots.entriesOfSlot('sidebar.panellist.actions').length > 0,
    subscribe: (listener: () => void) => ctx.slots.subscribe('sidebar.panellist.actions', listener),
  }

  const injectProps = (): SidebarRootInjected => ({
    // The shell's New Session button rides the Workspace UI's shared action
    // (current Session Workspace, then recent Workspace).
    startSession: (workspaceId) => { workspaceNavigation.startSession(workspaceId) },
    toggleSidebar: () => { ctx.layout.toggleSidebar() },
    selectPanel: (id) => { ctx.layout.selectPanel(id) },
    setPinned: panelPins.setPinned,
    trackEntryClick: (attributes) => { ctx.get('productAnalytics')?.track('sidebar_menu_click', attributes) },
    hooks: {
      panels,
      shortcuts: ctx.shortcuts.catalog,
      entryPins: panelPins.unpinned,
      entryActions,
      settingsSeats,
      teamSeats,
      workspacesSeats,
    },
  })
  ctx.slots.inject('sidebar', function* () {
    yield ctx.slots.registerFactory({
      name: 'sidebar.panel.icon', scope: 'root', inline: true,
      children: { 'sidebar.panellist': { kind: 'list', scope: 'root' } },
    }, PanelIcon)
    yield ctx.slots.registerFactory({
      name: 'sidebar.panel.trailing', scope: 'root', inline: true,
      children: { 'sidebar.panellist.trailing': { kind: 'list', scope: 'root', inline: true } },
    }, PanelTrailing)
    yield ctx.slots.register({
      name: 'sidebar',
      locale: NS,
      children: {
        'sidebar.brand.mark': { kind: 'single', scope: 'root' },
        'sidebar.brand.name': { kind: 'single', scope: 'root' },
        'sidebar.toggle.badge': { kind: 'single', scope: 'root' },
        'sidebar.panellist.actions': { kind: 'list', scope: 'root' },
        'sidebar.workspaces': { kind: 'single', scope: 'root', inject: SIDEBAR_SECTION_INJECT },
        'sidebar.teams': { kind: 'single', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
        'sidebar.footer.action': { kind: 'list', scope: 'root' },
        'sidebar.session.action': { kind: 'hoc', scope: 'root' },
      },
      inject: injectProps,
    }, SidebarRoot)
  })
  // The wide workspace header hosts the shell controls, so the expanded
  // sidebar drops its separate logo row. These entries arrive with the
  // workspaces occupant's declaration of the two header slots.
  ctx.slots.inject('sidebar.workspaces.header.leading', () => ctx.slots.register({
    name: 'sidebar.workspaces.header.leading',
    locale: NS,
    inject: injectProps,
  }, WorkspaceHeaderLeading))
  ctx.slots.inject('sidebar.workspaces.header.trailing', () => ctx.slots.register({
    name: 'sidebar.workspaces.header.trailing',
    locale: NS,
    inject: injectProps,
  }, WorkspaceHeaderTrailing))
  // macOS desktop hides the collapsed sidebar entirely, so the open/New
  // Session controls move into the frame's window-chrome seat beside the
  // traffic lights; the occupant reuses the shell's injected actions, and
  // the AppFrame mounts the seat only while the column is fully hidden.
  ctx.slots.inject('shell.leading', () => ctx.slots.register({
    name: 'shell.leading',
    locale: NS,
    inject: injectProps,
  }, HeaderLeadingControls))
  syncSidebarPanels()
}
