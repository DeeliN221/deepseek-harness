/** Settings section listing the panels that no longer live in the sidebar header. */
import { useMemo } from 'react'
import { IconChevronRightOutlineRegular, IconWindowOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: pulls the settings slot declarations into this program.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelMetadata } from './contract/slots.ts'
import { SETTINGS_PANEL_IDS } from './panel-order.ts'
import css from './SettingsPagesSection.module.css'

/** Panel ids of the section's fixed registration. */
export const SETTINGS_PAGES_SECTION_ID = 'sidebar-pages'

/** Navigation state and panel metadata injected into the Settings section. */
export interface SettingsPagesInjected {
  /** Select a registered main panel. */
  selectPanel: (id: MainPanelId) => void
  /** Live metadata for every registered `sidebar.panellist` entry. */
  hooks: {
    panels: ObservableSnapshot<readonly SidebarPanelMetadata[]>
  }
}

/** Props composed for the `settings.section` entry. */
export type SettingsPagesSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'sidebar'>
  & PropsRenderFactories
  & InjectFace<SettingsPagesInjected>

/**
 * Render the Settings section that opens panels moved out of the sidebar header.
 * @param props - leave action, injected navigation and panel metadata, and localized copy.
 * @returns the section, or nothing while none of its panels are registered.
 */
export function SettingsPagesSection({
  close, selectPanel, usePanels, renderFactorySlot, t,
}: SettingsPagesSectionProps) {
  const panels = usePanels(snapshot => snapshot)
  const entries = useMemo(
    () => SETTINGS_PANEL_IDS.flatMap((id) => {
      const panel = panels.find(entry => entry.id === id)
      return panel === undefined ? [] : [panel]
    }),
    [panels],
  )
  if (entries.length === 0) return null
  return (
    <div className={css.section}>
      <h2 className={css.title}>{t('pages.nav')}</h2>
      <div className={css.card}>
        {entries.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            className={css.row}
            onClick={() => {
              selectPanel(id)
              close()
            }}
          >
            <span className={css.glyph} aria-hidden="true">
              {renderFactorySlot('sidebar.panel.icon', { id, size: 16, active: false })}
            </span>
            <span className={css.label}>{label}</span>
            <IconChevronRightOutlineRegular size={14} className={css.chevron} aria-hidden="true" />
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * Render the Settings navigation icon for the Pages section.
 * @param props - requested icon edge.
 * @returns the section icon.
 */
export function SettingsPagesIcon({ size }: PropsRuntime<'settings.section.icon'>) {
  return <IconWindowOutlineMedium size={size} />
}
