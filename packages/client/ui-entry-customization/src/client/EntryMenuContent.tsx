/** Unpinned sidebar entries, plugin discovery while reachable, and creation. */
import { useCallback } from 'react'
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

/** One entry the sidebar's More menu lists. */
type EntryMenuEntry = EntryMenuContentProps['entries'][number]

/**
 * Render one listed entry with its open and pin actions bound to that entry.
 * @param props - the entry and the menu's dismissal, open, pin, and icon rendering.
 * @returns the entry row.
 */
function EntryMenuRow({ entry, onDismiss, onOpen, onPinnedChange, t, renderFactorySlot }: {
  readonly entry: EntryMenuEntry
  readonly onDismiss: EntryMenuContentProps['onDismiss']
  readonly onOpen: EntryMenuContentProps['onOpen']
  readonly onPinnedChange: EntryMenuContentProps['onPinnedChange']
  readonly t: EntryMenuContentProps['t']
  readonly renderFactorySlot: EntryMenuContentProps['renderFactorySlot']
}) {
  const open = useCallback((): void => { onDismiss(); onOpen(entry.id) }, [entry.id, onDismiss, onOpen])
  const pin = useCallback((): void => { onDismiss(); onPinnedChange(entry.id, true) }, [entry.id, onDismiss, onPinnedChange])
  return <div className={css.sidebarEntry}>
    <MenuItemButton current={entry.active === true} icon={(
      <span className={css.entryIcon} aria-hidden="true">
        {renderFactorySlot('sidebar.panel.icon', { id: entry.id, size: 16, active: entry.active === true })}
      </span>
    )}
    onSelect={open}>
      <span className={css.entryName}>
        <span className={css.entryTitle}>{entry.label}</span>
        {entry.active === true && <IconCheckOutlineRegular size={16} className={css.activeMark} />}
      </span>
    </MenuItemButton>
    <span className={css.pinAnchor}>
      <Tooltip label={t('pinTooltip')} side="bottom" align="end" delayMs={500} portal>
        <Button size="sm" role="menuitem" className={css.pinButton} aria-label={t('pin', { name: entry.label })}
          onClick={pin}>
          <IconPinOutlineRegular size={14} />
        </Button>
      </Tooltip>
    </span>
  </div>
}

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
  const install = useCallback((): void => { onDismiss(); browsePlugins() }, [browsePlugins, onDismiss])
  const create = useCallback((): void => { onDismiss(); createPlugin() }, [createPlugin, onDismiss])
  return <>
    {moreEntries.map(entry => <EntryMenuRow key={entry.id} entry={entry} onDismiss={onDismiss}
      onOpen={onOpen} onPinnedChange={onPinnedChange} t={t} renderFactorySlot={renderFactorySlot} />)}
    {browsable && <MenuItemButton separatorBefore={moreEntries.length > 0} icon={<IconPluginPinwheelOutlineRegular size={16} />}
      onSelect={install}>
      {t('install')}
    </MenuItemButton>}
    <MenuItemButton icon={<IconPlusOutlineRegular size={16} />} separatorBefore={!browsable && moreEntries.length > 0}
      onSelect={create}>
      {t('create')}
    </MenuItemButton>
  </>
}
