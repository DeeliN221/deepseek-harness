/**
 * Shell controls for the wide workspace section header.
 *
 * The expanded sidebar folds its separate logo row into the workspace header:
 * the settings gear and panel tools render at the head, and the collapse
 * toggle at the tail. The collapsed rail, the team view and compositions
 * without a workspace region keep the logo row in SidebarRoot.
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  IconPanelLeftOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SidebarPanelMetadata, SidebarRootInjected } from './contract/slots.ts'
import { splitToolPanels } from './panel-order.ts'
import { NavGlyph } from './nav-icons.tsx'
import css from './SidebarRoot.module.css'

/** Props of the shell controls at the start of the workspace header. */
export type WorkspaceHeaderLeadingProps =
  PropsRuntime<'sidebar.workspaces.header.leading'>
  & InjectFace<SidebarRootInjected>
  & PropsRenderFactories
  & PropsLocale<'sidebar'>

/** Props of the collapse toggle at the end of the workspace header. */
export type WorkspaceHeaderTrailingProps =
  PropsRuntime<'sidebar.workspaces.header.trailing'>
  & InjectFace<SidebarRootInjected>
  & PropsLocale<'sidebar'>

/**
 * Render the settings gear and the panel tool strip in the workspace header.
 * @param props - injected panel metadata, seat occupancy, shortcuts and actions, plus the locale seat.
 * @returns the leading controls of the header.
 */
export function WorkspaceHeaderLeading({
  usePanels, useSettingsSeats, useRemoteAccess, usePanelInfo, selectPanel, renderFactorySlot, t,
}: WorkspaceHeaderLeadingProps) {
  const panels = usePanels(snapshot => snapshot)
  const canSettings = useRemoteAccess('settings/describe')
  const hasSettingsSeat = useSettingsSeats(occupied => occupied)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const { lead: leadPanels, rest: restPanels } = splitToolPanels(panels)
  const toolsRef = useRef<HTMLElement | null>(null)
  const [toolsOverflow, setToolsOverflow] = useState<'none' | 'start' | 'end' | 'both'>('none')
  useEffect(() => {
    const node = toolsRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const start = node.scrollLeft
      const size = node.clientWidth
      const total = node.scrollWidth
      const before = start > 1
      const after = start + size < total - 1
      setToolsOverflow(before && after ? 'both' : before ? 'start' : after ? 'end' : 'none')
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    for (const child of Array.from(node.children)) observer.observe(child)
    node.addEventListener('scroll', update, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', update)
    }
  }, [canSettings, hasSettingsSeat, panels])

  const settingsTool = canSettings && hasSettingsSeat
    ? (
      <Tooltip label={t('tools.settings')} delayMs={400} side="bottom" portal>
        <button
          type="button"
          className="dshsn-icon"
          aria-label={t('tools.settings')}
          data-dshsn-tool="settings"
          onClick={() => {
            document.querySelector<HTMLElement>('[data-slot="sidebar.settings"]')
              ?.querySelector<HTMLButtonElement>('button')?.click()
          }}
        >
          <span className="dshsn-glyph" aria-hidden="true">
            <NavGlyph name="settings" size={16} />
          </span>
        </button>
      </Tooltip>
    )
    : null

  const panelButton = ({ id, label }: SidebarPanelMetadata) => (
    <button
      key={id}
      type="button"
      className={clsx('dshsn-icon', activePanelId === id && 'dshsn-iconOn')}
      aria-label={label}
      aria-current={activePanelId === id ? 'page' : undefined}
      aria-describedby={`${id}-trailing`}
      data-dshsn-panel={id}
      onFocus={(event) => { event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}
      onClick={() => { selectPanel(id) }}
    >
      <span className="dshsn-glyph" aria-hidden="true">
        {renderFactorySlot('sidebar.panel.icon', { id, size: 16, active: activePanelId === id })}
      </span>
      <span id={`${id}-trailing`} className={css.panelTrailing}>
        {renderFactorySlot('sidebar.panel.trailing', { id, wide: true, active: activePanelId === id })}
      </span>
    </button>
  )

  return (
    <div
      className="dshsn-headerLeading"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-dshsn-panel]'),
        )
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        if (index < 0) return
        const next = event.key === 'ArrowRight' ? index + 1 : index - 1
        if (next < 0 || next >= buttons.length) return
        event.preventDefault()
        buttons[next]?.focus()
      }}
    >
      {settingsTool}
      {leadPanels.length > 0 && (
        <div className="dshsn-lead">
          {leadPanels.map(panelButton)}
        </div>
      )}
      <div className="dshsn-toolsWrap" data-overflow={toolsOverflow} data-wide="true">
        <nav ref={toolsRef} className="dshsn-tools" aria-label={t('panels.label')} data-wide="true">
          {restPanels.map(panelButton)}
        </nav>
      </div>
    </div>
  )
}

/**
 * Render the collapse toggle at the tail of the wide workspace header.
 * @param props - the sidebar toggle action, shortcut catalog hook and locale seat.
 * @returns the header's trailing collapse control.
 */
export function WorkspaceHeaderTrailing({ toggleSidebar, useShortcuts, t }: WorkspaceHeaderTrailingProps) {
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const toggleLabel = t('toggle.collapse')
  return (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side="bottom" portal>
      <button
        data-sidebar-toggle
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={16} />
      </button>
    </Tooltip>
  )
}
