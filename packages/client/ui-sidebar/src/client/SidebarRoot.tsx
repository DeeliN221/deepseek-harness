/**
 * Sidebar shell: column geometry and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. Settings and
 * footer actions stay mounted off-screen (parkedSeats) while the strip's
 * resident tools drive their triggers, so their own providers keep their
 * dialog, account and achievement state. The workspace/session browsing region
 * between the global panel row and the foot is the `sidebar.workspaces`
 * registrant's — and, on the 智能体团队 view, the `sidebar.teams` registrant's;
 * the shell hands both the wide flag (plus an expand request callback for the
 * browser). Through the browser's hookContext, the shell also hands it the
 * scroller hook that continues wheel scrolling over the sidebar viewport into
 * its list.
 *
 * The column also owns whether the scroll regions nested in it draw a
 * scrollbar at all: the shell tracks the pointer and rebinds ui-theme's
 * scrollbar indirection away while it is elsewhere, so a list the user is not
 * pointing at carries no bar.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  focusWithoutRing, IconPanelLeftOutlineRegular,
  isBehindModal, isDarwinDesktop, Tooltip, useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  SidebarPanelMetadata, SidebarRootComponentProps, SidebarSectionHookContext,
} from './contract/slots.ts'
import { FIXED_PANEL_ID } from './panel-pins.ts'
import { splitToolPanels } from './panel-order.ts'
import { NavGlyph } from './nav-icons.tsx'
import { createScrollHandoff } from './scroll-handoff.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * How long the column's scrollbars stay drawn after the pointer leaves it.
 * The bar is a pointer affordance here, and hiding it on the leave event
 * itself makes it blink out while the pointer is only crossing the column's
 * edge — on the way to the conversation, or around a portalled menu.
 */
const SCROLLBAR_LINGER_MS = 2000

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  drawer,
  toggleSidebar,
  selectPanel,
  trackEntryClick,
  useRemoteAccess,
  usePanels,
  useSettingsSeats,
  useFooterActions,
  useWorkspacesSeats,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  const pluginsPanel = panels.find(({ id }) => id === FIXED_PANEL_ID)
  // Logo row, left to right: 「成就」→「上下文洞察」→ 插件 tab → 工具行 → 折叠按钮.
  // 前两个是常驻入口（不随工具行滚动），排在插件 tab 左侧；工具行只放其余
  // 面板入口，按注册顺序跟在插件 tab 后面。「成就」不是面板而是 parked 的
  // 页脚动作代理（hasFooterAction），所以它不出现在 splitToolPanels 里。
  const { lead: leadPanels, rest: restPanels } = splitToolPanels(panels)
  // 设置/成就的常驻入口只在座位真有注册者时才渲染（槽订阅的布尔快照），
  // 设置还额外跟随访问快照——工具行绝不出现点不到东西的图标。
  const canSettings = useRemoteAccess('settings/describe')
  const hasSettingsSeat = useSettingsSeats(occupied => occupied)
  const hasFooterAction = useFooterActions(occupied => occupied)
  // 宽栏时设置齿轮交给工作区段头（段头就在它旁边，顶部行因此少一枚入口），
  // 段头不存在时仍留在工具行。
  const hasWorkspacesSeat = useWorkspacesSeats(occupied => occupied)
  const toolsRef = useRef<HTMLElement | null>(null)
  const [toolsOverflow, setToolsOverflow] = useState<'none' | 'start' | 'end' | 'both'>('none')
  useEffect(() => {
    const node = toolsRef.current
    if (node === null || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const vertical = node.getAttribute('data-wide') === 'false'
      const start = vertical ? node.scrollTop : node.scrollLeft
      const size = vertical ? node.clientHeight : node.clientWidth
      const total = vertical ? node.scrollHeight : node.scrollWidth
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
  }, [canSettings, hasFooterAction, hasSettingsSeat, panels, width])
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const toggleLabel = collapsed ? t('toggle.open') : t('toggle.collapse')
  // Wide content stays mounted while the collapse animates (fading via
  // .collapsed .wide), unmounts at settle, and remounts right away on expand.
  // A closed drawer retains its content with the rail phase already settled.
  const [settled, setSettled] = useState(collapsed)
  useEffect(() => {
    if (drawer || !collapsed) { setSettled(collapsed); return }
    const timer = window.setTimeout(() => { setSettled(true) }, COLLAPSE_SETTLE_MS)
    return () => { window.clearTimeout(timer) }
  }, [collapsed, drawer])
  const windowsTitlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  const wide = drawer || (windowsTitlebar ? !collapsed : !collapsed || !settled)
  const [scrollHandoff] = useState(createScrollHandoff)
  const sectionHookContext = useMemo<SidebarSectionHookContext>(
    () => ({ useSectionScroller: scrollHandoff.useSectionScroller }), [scrollHandoff],
  )
  // The Windows caption menus occupy the strip to the right of these controls
  // (that is what --dsh-windows-menu-start reserves), so a right-side bubble
  // lands under their text. Below the caption is the only clear side.
  const captionTooltipSide = windowsTitlebar ? 'bottom' : 'right'
  // Freeze the content at its expanded width while it fades out (collapsed
  // && wide): the sliding column then clips it instead of reflowing it. The
  // rail layout (.collapsed styles) only applies once the fade settles.
  const lastWideWidth = useRef(width)
  if (drawer || !collapsed) lastWideWidth.current = width

  // A closed drawer returns to the static rail; only a live collapse fades it in.
  const animateRail = useRef(!collapsed)
  if (drawer || !collapsed) animateRail.current = !collapsed

  // Scrollbars in the column follow the pointer (.quietBars rebinds them
  // away): drawn while it is inside, and for SCROLLBAR_LINGER_MS after it
  // leaves. A pointer that returns within that window cancels the pending
  // hide rather than restarting from a hidden bar.
  const column = useRef<HTMLDivElement>(null)
  const sidebarFocus = useRef<Element | null>(null)
  const [coveredBySettings, setCoveredBySettings] = useState(false)
  useLayoutEffect(() => {
    const document = column.current?.ownerDocument
    if (document === undefined) return
    const update = (): void => { setCoveredBySettings(document.querySelector('[data-shortcut-modal="settings"][role="dialog"][aria-modal="true"]') !== null) }
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['role', 'aria-modal', 'data-shortcut-modal'] })
    return () => { observer.disconnect() }
  }, [])
  useModalLayer(column, drawer && !collapsed && !coveredBySettings, toggleSidebar)
  useLayoutEffect(() => {
    if (!collapsed) return
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some(id => document.getElementById(id)?.contains(document.activeElement))
    if (sidebarFocus.current !== document.activeElement && !ownsMenuFocus) return
    const opener = drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed])
  const [pointerInside, setPointerInside] = useState(false)
  const lingerTimer = useRef<number | undefined>(undefined)
  const armLinger = (): void => {
    if (lingerTimer.current !== undefined) return
    lingerTimer.current = window.setTimeout(() => {
      lingerTimer.current = undefined
      setPointerInside(false)
    }, SCROLLBAR_LINGER_MS)
  }
  const cancelLinger = (): void => {
    window.clearTimeout(lingerTimer.current)
    lingerTimer.current = undefined
  }
  // Leaving is decided by the column's BOX, not by DOM containment, and only
  // while the bars are drawn. ui-settings renders its full-viewport panel as a
  // fixed-position DESCENDANT of this column, so a pointer moved onto that
  // panel — or onto the conversation once it closes — fires no `pointerleave`
  // here, and the bars would stay drawn over a column nobody is pointing at.
  // The element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  useEffect(() => {
    if (!pointerInside) return
    const onMove = (event: PointerEvent): void => {
      const rect = column.current?.getBoundingClientRect()
      /* v8 ignore next -- the listener only exists while the column is mounted and revealed. */
      if (rect === undefined) return
      const inside = event.clientX >= rect.left && event.clientX < rect.right
        && event.clientY >= rect.top && event.clientY < rect.bottom
      if (inside) cancelLinger()
      else armLinger()
    }
    document.addEventListener('pointermove', onMove)
    return () => {
      document.removeEventListener('pointermove', onMove)
      cancelLinger()
    }
  }, [pointerInside])

  const darwinDesktop = isDarwinDesktop()
  // Rail resting state is the whale mark; hovering swaps in the panel icon
  // (the expand affordance, figma sidebar-hover flow). Expanded it is a plain
  // panel icon.
  const toggle = (
    <Tooltip label={toggleLabel} shortcutKeys={shortcut?.keys} delayMs={500} side={captionTooltipSide} portal={drawer}>
      <button
        data-sidebar-toggle
        data-modal-autofocus={drawer || undefined}
        type="button"
        className={clsx(css.iconButton, css.toggle)}
        aria-label={toggleLabel}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { toggleSidebar() }}
      >
        {/* Rail icons render at 18 (figma rail spec); expanded keeps the glyph-native sizes. */}
        <IconPanelLeftOutlineRegular className={css.panelIcon} size={wide || windowsTitlebar ? 16 : 18} />
        {!wide && renderSlot('sidebar.toggle.badge', {})}
      </button>
    </Tooltip>
  )

  // Ambient glyph motion pauses while the page is hidden, and a pointerdown
  // (mouse, pen or touch) tags the pressed button for one full feedback run —
  // touch has no hover, so `:active` alone would cut the gesture short.
  useEffect(() => {
    const onVisibility = (): void => {
      column.current?.classList.toggle('nav-idle-paused', document.hidden)
    }
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility()
    return () => { document.removeEventListener('visibilitychange', onVisibility) }
  }, [])
  useEffect(() => {
    const timers = new Set<number>()
    const onPointerDown = (event: PointerEvent): void => {
      const button = (event.target as Element | null)?.closest('button[aria-label]')
      if (button === null || button === undefined) return
      button.setAttribute('data-nav-tap', '')
      const timer = window.setTimeout(() => {
        button.removeAttribute('data-nav-tap')
        timers.delete(timer)
      }, 700)
      timers.add(timer)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [])

  // 设置与成就的座位保持挂载但移出可视流（parkedSeats）：SettingsRoot 的
  // 对话框、AccountMenu 的登录态与成就浮层都由它们自己持有，工具行只代理
  // 点一下它们的触发按钮，绝不为了「看起来常驻」把座位搬到工具行里重挂载。
  const parked = useRef<HTMLDivElement>(null)
  /**
   * Click the trigger of one parked seat.
   * @param seat - slot key of the parked seat.
   * @param labels - candidate names for a list seat; a single-seat hole needs none.
   */
  const clickParked = (seat: 'sidebar.settings' | 'sidebar.footer.action', labels: readonly string[]): void => {
    const scope = parked.current?.querySelector<HTMLElement>(`[data-slot="${seat}"]`)
    const buttons = [...(scope?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    const named = buttons.find((button) => {
      const name = button.getAttribute('aria-label') || button.textContent || ''
      return labels.some(label => name.toLocaleLowerCase().includes(label.toLocaleLowerCase()))
    })
    // 单座槽（设置）只有一个触发器；列表槽（页脚动作）可能有多个，按名字定位，
    // 仅当只剩一个时才回退到它，避免点开别人的动作。
    const target = named ?? (buttons.length === 1 ? buttons[0] : undefined)
    target?.click()
  }

  /**
   * One global-panel entry. The same markup serves the resident lead group and
   * the scrollable strip, so selection state, keyboard order and the focus
   * reveal cannot drift between the two rows.
   * @param panel - registered panel identity and its resolved label.
   * @returns the panel's launcher button.
   */
  const panelButton = ({ id, label }: SidebarPanelMetadata) => (
    <button
      key={id}
      type="button"
      className={clsx('dshsn-icon', activePanelId === id && 'dshsn-iconOn')}
      aria-label={label}
      aria-current={activePanelId === id ? 'page' : undefined}
      data-dshsn-panel={id}
      onFocus={(event) => { event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}
      onClick={() => { selectPanel(id) }}
    >
      <span className="dshsn-glyph" aria-hidden="true">
        {renderFactorySlot('sidebar.panel.icon', { id, size: 16, active: activePanelId === id })}
      </span>
    </button>
  )

  // 插件 tab 左侧的两个常驻入口：成就（parked 页脚动作代理）+ 上下文洞察。
  // 两者都不进下面的滚动画廊，窄屏时也不会被插件 tab 挤走。
  const leadTools = (hasFooterAction || leadPanels.length > 0) && (
    <div className="dshsn-lead">
      {hasFooterAction && (
        <Tooltip label={t('tools.achievements')} delayMs={400} side="bottom">
          <button
            type="button"
            className="dshsn-icon"
            aria-label={t('tools.achievements')}
            data-dshsn-tool="achievements"
            onFocus={(event) => { event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}
            onClick={() => { clickParked('sidebar.footer.action', [t('tools.achievements'), '成就']) }}
          >
            <span className="dshsn-glyph" aria-hidden="true">
              <NavGlyph name="achievements" size={16} />
            </span>
          </button>
        </Tooltip>
      )}
      {leadPanels.map(panelButton)}
    </div>
  )

  // 工作区 / 智能体团队: one segmented control where the section header used to
  // be. The choice drives both the main view and the region below, and it
  // survives a reload through localStorage.
  const VIEW_KEY = 'dsh-sidebar-view'
  const [sidebarView, setSidebarView] = useState<'workspace' | 'team'>(() => {
    try { return window.localStorage.getItem(VIEW_KEY) === 'team' ? 'team' : 'workspace' } catch { return 'workspace' }
  })
  useEffect(() => {
    try { window.localStorage.setItem(VIEW_KEY, sidebarView) } catch { /* private mode: keep the session state */ }
  }, [sidebarView])
  // 智能体团队是侧栏自己的区域视图（`sidebar.teams`），不再把 bot-team 面板
  // 塞进主区域：切过去时主区域保持当前会话；切回工作区才退回会话视图。
  const chooseView = (next: 'workspace' | 'team'): void => {
    setSidebarView(next)
    if (next === 'workspace' && activePanelId != null) selectPanel(null)
  }
  // 设置齿轮：座位永远停在 parkedSeats 里（对话框与账号状态跟着它），这里只做代理。
  // 宽栏且工作区段头在场时把它交给段头渲染，否则留在工具行（折叠 rail、团队视图、
  // 以及没有段头承载的部署）。
  const settingsTool = canSettings && hasSettingsSeat
    ? (
      <Tooltip label={t('tools.settings')} delayMs={400} side="bottom">
        <button
          type="button"
          className="dshsn-icon"
          aria-label={t('tools.settings')}
          data-dshsn-tool="settings"
          onClick={() => { clickParked('sidebar.settings', []) }}
        >
          <span className="dshsn-glyph" aria-hidden="true">
            <NavGlyph name="settings" size={16} />
          </span>
        </button>
      </Tooltip>
    )
    : null
  const settingsInSectionHeader = settingsTool !== null && wide
    && sidebarView === 'workspace' && hasWorkspacesSeat

  // The scrollable strip behind the Plugins launcher: the remaining tools, plus
  // the settings gear while its section-header seat is not carrying it. The tab
  // row is built separately (below).
  const toolsNav = (
    <div
      className="dshsn-toolsWrap"
      data-overflow={toolsOverflow}
      data-wide={wide ? 'true' : 'false'}
    >
      <nav
        ref={toolsRef}
        className="dshsn-tools"
        aria-label={t('panels.label')}
        data-wide={wide ? 'true' : 'false'}
      >
        {restPanels.map(panelButton)}
        {settingsInSectionHeader ? null : settingsTool}
      </nav>
    </div>
  )

  const viewSwitch = (
    <div className="dshsn-switch" role="tablist" aria-label={t('tabs.label')}>
      <button
        type="button"
        role="tab"
        aria-selected={sidebarView === 'workspace'}
        className={clsx('dshsn-switchOption', sidebarView === 'workspace' && 'dshsn-switchOn')}
        data-dshsn-view="workspace"
        onClick={() => { chooseView('workspace') }}
      >
        {t('tabs.workspace')}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={sidebarView === 'team'}
        className={clsx('dshsn-switchOption', sidebarView === 'team' && 'dshsn-switchOn')}
        data-dshsn-view="team"
        onClick={() => { chooseView('team') }}
      >
        {t('tabs.team')}
      </button>
    </div>
  )

  return (
    <div
      ref={column}
      onFocusCapture={(event) => { sidebarFocus.current = event.target }}
      role={drawer ? 'dialog' : undefined}
      data-shortcut-modal={drawer ? 'sidebar' : undefined}
      aria-modal={drawer && !collapsed ? true : undefined}
      aria-label={drawer ? t('navigation.label') : undefined}
      tabIndex={drawer ? -1 : undefined}
      className={clsx(
        css.root, !wide && css.collapsed, !wide && animateRail.current && css.railIn,
        !drawer && collapsed && wide && css.fading, !pointerInside && css.quietBars,
      )}
      style={wide ? { width: !drawer && collapsed ? lastWideWidth.current : width } : undefined}
      onPointerEnter={() => {
        cancelLinger()
        setPointerInside(true)
      }}
      onPointerLeave={() => { armLinger() }}
    >
      {/* macOS hiddenInset titlebar: retain traffic-light clearance and the collapsed toggle. */}
      {darwinDesktop && <div className={css.topStrip} data-window-drag>{!wide && toggle}</div>}
      {/* Logo row order (2026-11-30): 成就 → 上下文洞察 → 插件 tab → 工具行 → 折叠。
          The arrow-key walk spans the whole row (not just the strip) so the
          resident lead buttons stay reachable from the keyboard. */}
      <div
        className={css.logoRow}
        data-window-drag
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
        {leadTools}
        {pluginsPanel !== undefined && (
          <Tooltip label={pluginsPanel.label} delayMs={500} side="bottom" portal>
            <button
              type="button"
              className={clsx(css.iconButton, css.pluginsButton)}
              data-dshsn-plugins="true"
              aria-label={pluginsPanel.label}
              aria-current={activePanelId === pluginsPanel.id ? 'page' : undefined}
              onClick={() => {
                trackEntryClick({ menu_name: 'plugin', position: 'sidebar' })
                selectPanel(pluginsPanel.id)
              }}
            >
              <span className={css.panelGlyph} aria-hidden="true">
                {renderFactorySlot('sidebar.panel.icon', { id: pluginsPanel.id, size: 16, active: activePanelId === pluginsPanel.id })}
              </span>
            </button>
          </Tooltip>
        )}
        {toolsNav}
        {(!darwinDesktop || wide) && toggle}
      </div>

      {/* Second row: 工作区 / Bot Team only. */}
      {viewSwitch}

      {/* The label fades before the hover/focus shortcut, including on translucent backgrounds. */}

      {/* Settings and footer actions (achievements) stay mounted in their own
          column context, out of flow; the strip's resident tools open them
          through their own triggers. */}
      <div ref={parked} className={css.parkedSeats} aria-hidden="true">
        {renderSlot('sidebar.settings', { wide })}
        {renderSlot('sidebar.footer.action', { wide })}
      </div>

      <div className={css.scrollRegion}>
        <div
          ref={scrollHandoff.bindViewportRef}
          className={css.scrollArea}
          data-sidebar-scrollport={wide ? '' : undefined}
        >
          <div
            className={clsx(css.regionArea, sidebarView === 'team' && css.regionAreaTeam)}
            data-sidebar-view={sidebarView}
          >
            {sidebarView === 'workspace'
              ? renderSlot('sidebar.workspaces', {
                wide,
                expandSidebar: () => { if (collapsed) toggleSidebar() },
                // Spreading only when carried keeps the optional owner fact
                // absent (exactOptionalPropertyTypes) instead of `undefined`.
                ...(settingsInSectionHeader ? { headerLeading: () => settingsTool } : {}),
              }, { hookContext: sectionHookContext })
              : renderSlot('sidebar.teams', {
                wide,
                expandSidebar: () => { if (collapsed) toggleSidebar() },
              })}
          </div>
        </div>
        <span className={css.scrollFade} aria-hidden="true" />
      </div>

    </div>
  )
}
