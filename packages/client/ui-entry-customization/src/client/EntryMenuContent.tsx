/** Unpinned sidebar entries, plugin discovery while reachable, and creation. */
import {
  Button, IconCheckOutlineRegular, IconPinOutlineRegular, IconPluginPinwheelOutlineRegular, IconPlusOutlineRegular, MenuItemButton, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './EntryMenu.module.css'

/** Footer actions injected into the sidebar's More menu. */
export interface EntryMenuInjected {
  readonly hooks: {
    /** Whether the Plugins page navigation service is present; the discovery row shows only while it is. */
    readonly pluginNavigation: HostObservable<boolean>
  }
  /** Open the Plugins main list. */
  readonly browsePlugins: () => void
  /** Start a Creator draft with the sidebar prompt without sending it. */
  readonly createPlugin: () => void
}

type EntryMenuContentProps = PropsRuntime<'sidebar.panellist.actions'>
  & PropsRenderFactories & PropsLocale<'entryCustomization'> & InjectFace<EntryMenuInjected>

/**
 * Render the sidebar's unpinned entries, followed by discovery and Creator actions.
 * @param props - Owner dismissal callback, injected actions, and localized copy.
 * @returns Menu rows for the sidebar's More menu.
 */
export function EntryMenuContent({
  entries, onOpen, onPinnedChange, onDismiss, usePluginNavigation, browsePlugins, createPlugin, t, renderFactorySlot,
}: EntryMenuContentProps) {
  const moreEntries = entries.filter(entry => !entry.pinned)
  const browsable = usePluginNavigation(present => present)
  return <>
    {moreEntries.map(entry => <div key={entry.id} className={css.sidebarEntry}>
      <MenuItemButton current={entry.active === true}
        icon={(
          <span className={css.entryIcon} aria-hidden="true">
            {renderFactorySlot('sidebar.panel.icon', { id: entry.id, size: 16, active: entry.active === true })}
          </span>
        )}
        onSelect={() => { onDismiss(); onOpen(entry.id) }}>
        <span className={css.entryName}>
          <span className={css.entryTitle}>{entry.label}</span>
          {entry.active === true && <IconCheckOutlineRegular size={16} className={css.activeMark} />}
        </span>
      </MenuItemButton>
      <span className={css.pinAnchor}>
        <Tooltip label={t('pinTooltip')} side="bottom" align="end" delayMs={500} portal>
          <Button size="sm" role="menuitem" className={css.pinButton} aria-label={t('pin', { name: entry.label })}
            onClick={() => { onDismiss(); onPinnedChange(entry.id, true) }}>
            <IconPinOutlineRegular size={14} />
          </Button>
        </Tooltip>
      </span>
    </div>)}
    {browsable && <MenuItemButton separatorBefore={moreEntries.length > 0} icon={<IconPluginPinwheelOutlineRegular size={16} />}
      onSelect={() => { onDismiss(); browsePlugins() }}>
      {t('install')}
    </MenuItemButton>}
    <MenuItemButton icon={<IconPlusOutlineRegular size={16} />} separatorBefore={!browsable && moreEntries.length > 0}
      onSelect={() => { onDismiss(); createPlugin() }}>
      {t('create')}
    </MenuItemButton>
  </>
}
