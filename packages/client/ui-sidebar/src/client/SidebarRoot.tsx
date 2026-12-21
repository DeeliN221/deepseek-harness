/**
 * Sidebar shell: column geometry and global panel navigation.
 * Collapse is a slide plus crossfade:
 * content freezes at its expanded width (inline style) and fades out in place
 * while the sliding column (AppFrame grid tracks) clips it — nothing reflows
 * mid-slide. At settle the wide-only content unmounts and the upper
 * controls enter the 56px rail from the same horizontal offset (one icon each,
 * same top-down order) on one fade that ends with the slide. Settings and
 * footer actions stay mounted off-screen (parkedSeats) while the row's own
 * launcher drives its trigger, so their providers keep their dialog and
 * account state. The workspace/session browsing region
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
import type { PointerEvent as ReactPointerEvent } from 'react'
import clsx from 'clsx'
import {
  FishLogo, focusWithoutRing, IconPanelLeftOutlineRegular,
  isBehindModal, isDarwinDesktop, Tooltip, useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  SidebarPanelMetadata, SidebarRootComponentProps, SidebarSectionHookContext,
} from './contract/slots.ts'
import { splitToolPanels } from './panel-order.ts'
import { NavGlyph } from './nav-icons.tsx'
import { createScrollHandoff } from './scroll-handoff.ts'
import css from './SidebarRoot.module.css'

/** Wide-content unmount delay; matches the 150ms wide-content fade-out. */
const COLLAPSE_SETTLE_MS = 150

/**
 * Render the sidebar column shell.
 * @param props - composed slot props (runtime share + injected callbacks, contract/slots.ts).
 * @returns the sidebar element tree.
 */
export function SidebarRoot({
  collapsed,
  width,
  drawer,
  animating,
  toggleSidebar,
  selectPanel,
  useRemoteAccess,
  usePanels,
  useSettingsSeats,
  useTeamSeats,
  useWorkspacesSeats,
  useShortcuts,
  usePanelInfo,
  t,
  renderSlot,
  renderFactorySlot,
}: SidebarRootComponentProps) {
  const panels = usePanels(snapshot => snapshot)
  const activePanelId = usePanelInfo(info => info.activePanelId)
  // Logo row, left to right: 设置齿轮（品牌位）→「上下文洞察」→ 工具行 → 折叠
  // 按钮. 上下文洞察是常驻入口（不随工具行滚动）；工具行只放其余面板入口，
  // 按注册顺序排在它后面。
  const { lead: leadPanels, rest: restPanels } = splitToolPanels(panels)
  // 设置齿轮只在座位真有注册者、且访问快照允许时才渲染（槽订阅的布尔快照），
  // 顶部行绝不出现点不到东西的图标。
  const canSettings = useRemoteAccess('settings/describe')
  const hasSettingsSeat = useSettingsSeats(occupied => occupied)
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
  }, [canSettings, hasSettingsSeat, panels, width])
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

  // Scrollbars in the column follow the pointer: .quietBars rebinds them away
  // whenever the pointer is outside, and its stylesheet owns the delay and
  // fade, so a pointer that returns before the fade starts sees no change.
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
  const [pointerInside, setPointerInside] = useState(false)
  // Inside is decided by the column's BOX, not by DOM containment, for every
  // pointer move that reaches the column. ui-settings renders its
  // full-viewport panel as a fixed-position DESCENDANT of this column, and the
  // column's menus and tooltips are React portals, so a pointer over them
  // fires no `pointerleave` here while their moves still bubble to it. The
  // element's own leave stays as the one signal geometry cannot give: a
  // pointer that leaves the window emits no further moves.
  const trackPointer = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    setPointerInside(event.clientX >= rect.left && event.clientX < rect.right
      && event.clientY >= rect.top && event.clientY < rect.bottom)
  }

  const darwinDesktop = isDarwinDesktop()
  // The rail keeps the panel icon, the expand affordance, on every pointer:
  // the brand mark resting there left the collapsed button unreadable as a
  // toggle and offered touch no hover to swap it.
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
        {!wide && (
          <span className={css.railMark} aria-hidden="true">
            {renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
          </span>
        )}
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

  // 设置与页脚动作的座位保持挂载但移出可视流（parkedSeats）：SettingsRoot 的
  // 对话框与 AccountMenu 的登录态都由它们自己持有，顶部行只代理点一下设置的
  // 触发按钮，绝不为了「看起来常驻」把座位搬到顶部行里重挂载。
  const parked = useRef<HTMLDivElement>(null)
  /** Click the trigger of the parked settings seat. */
  const clickParkedSettings = (): void => {
    const scope = parked.current?.querySelector<HTMLElement>('[data-slot="sidebar.settings"]')
    scope?.querySelector<HTMLButtonElement>('button')?.click()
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
      aria-describedby={`${id}-trailing`}
      data-dshsn-panel={id}
      onFocus={(event) => { event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }}
      onClick={() => { selectPanel(id) }}
    >
      <span className="dshsn-glyph" aria-hidden="true">
        {renderFactorySlot('sidebar.panel.icon', { id, size: 16, active: activePanelId === id })}
      </span>
      <span id={`${id}-trailing`} className={css.panelTrailing}>
        {renderFactorySlot('sidebar.panel.trailing', { id, wide, active: activePanelId === id })}
      </span>
    </button>
  )

  // 插件 tab 左侧的常驻入口：上下文洞察。它不进下面的滚动画廊，窄屏时也不会
  // 被插件 tab 挤走。
  const leadTools = leadPanels.length > 0 && (
    <div className="dshsn-lead">
      {leadPanels.map(panelButton)}
    </div>
  )

  // 工作区 / 智能体团队: one segmented control where the section header used to
  // be. The choice drives both the main view and the region below, and it
  // survives a reload through localStorage.
  const VIEW_KEY = 'dsh-sidebar-view'
  const hasTeamSeat = useTeamSeats(occupied => occupied)
  const hasWorkspacesSeat = useWorkspacesSeats(occupied => occupied)
  const [preferredView, setSidebarView] = useState<'workspace' | 'team'>(() => {
    try { return window.localStorage.getItem(VIEW_KEY) === 'team' ? 'team' : 'workspace' } catch { return 'workspace' }
  })
  const sidebarView = hasTeamSeat ? preferredView : 'workspace'
  useEffect(() => {
    try { window.localStorage.setItem(VIEW_KEY, preferredView) } catch { /* private mode: keep the session state */ }
  }, [preferredView])
  // 智能体团队是侧栏自己的区域视图（`sidebar.teams`），不再把 bot-team 面板
  // 塞进主区域：切过去时主区域保持当前会话；切回工作区才退回会话视图。
  const chooseView = (next: 'workspace' | 'team'): void => {
    setSidebarView(next)
    if (next === 'workspace' && activePanelId != null) selectPanel(null)
  }
  // 设置齿轮：座位永远停在 parkedSeats 里（对话框与账号状态跟着它），这里只做代理。
  // 宽栏时它顶替 logo 行的品牌图标（DeepSeek 鲸鱼）常驻在最左侧；折叠 rail 没有
  // 品牌位，仍回到工具行末端。
  const settingsTool = canSettings && hasSettingsSeat
    ? (
      <Tooltip label={t('tools.settings')} delayMs={400} side="bottom">
        <button
          type="button"
          className="dshsn-icon"
          aria-label={t('tools.settings')}
          data-dshsn-tool="settings"
          onClick={() => { clickParkedSettings() }}
        >
          <span className="dshsn-glyph" aria-hidden="true">
            <NavGlyph name="settings" size={16} />
          </span>
        </button>
      </Tooltip>
    )
    : null
  const settingsInBrandMark = settingsTool !== null && wide
  // Wide workspace view folds the logo row into the workspace header: the
  // settings gear and panel tools move to its leading slot, the collapse
  // toggle to its trailing slot. Other states keep the logo row.
  const headerFolded = settingsInBrandMark && sidebarView === 'workspace' && hasWorkspacesSeat
  useLayoutEffect(() => {
    if (!collapsed) return
    // The folded header's toggle unmounts when the rail settles; wait for the
    // rail toggle to mount before moving focus to it.
    if (wide && headerFolded && !drawer) return
    const active = document.activeElement
    const controlled = sidebarFocus.current?.getAttribute('aria-controls')?.split(/\s+/) ?? []
    const ownsMenuFocus = controlled.some(id => document.getElementById(id)?.contains(active))
    const lostWithFold = sidebarFocus.current instanceof Element
      && !sidebarFocus.current.isConnected
      && (active === null || active === document.body)
    if (sidebarFocus.current !== active && !ownsMenuFocus && !lostWithFold) return
    const opener = drawer
      ? column.current?.ownerDocument.querySelector<HTMLElement>('[data-sidebar-opener]')
      : column.current?.querySelector<HTMLElement>('[data-sidebar-toggle]')
    if (opener != null && !isBehindModal(opener)) focusWithoutRing(opener, { preventScroll: true })
  }, [drawer, collapsed, wide, headerFolded])

  // The scrollable strip behind the Plugins launcher: the remaining tools, plus
  // the settings gear while the logo row's brand seat is not carrying it (the
  // 56px rail). The tab row is built separately (below).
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
        {settingsInBrandMark ? null : settingsTool}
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
      data-sidebar-animating={animating || undefined}
      onPointerEnter={trackPointer}
      onPointerMove={trackPointer}
      onPointerLeave={() => { setPointerInside(false) }}
    >
      {/* Keep the panel list slot mounted so lazy panel providers (Automation
          tasks, Plugins, IM) materialize while the visible strip draws buttons
          from metadata. */}
      <span className="dshsn-panelProbe" hidden aria-hidden="true">
        {renderFactorySlot('sidebar.panel.icon', { id: '', size: 16, active: false, probe: true })}
      </span>
      {/* macOS hiddenInset titlebar: retain traffic-light clearance and the collapsed toggle. */}
      {darwinDesktop && <div className={css.topStrip} data-window-drag>{!wide && toggle}</div>}
      {/* Expanded workspace view folds this row into the workspace section
          header; the rail, team view and header-less compositions keep it. */}
      {!headerFolded && (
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
          {wide && (
          // 品牌位：设置齿轮顶替 DeepSeek 图标常驻在最左侧；设置座位缺席（没装
          // 设置插件，或访问快照不允许）时仍回退到品牌图标。
            <span className={css.brand} aria-hidden={settingsInBrandMark ? undefined : true}>
              <span className={css.brandIdentity}>
                <span className={css.brandMark}>
                  {settingsInBrandMark
                    ? settingsTool
                    : renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24} /> })}
                </span>
                <span className={css.brandName}>
                  {renderSlot('sidebar.brand.name', {})}
                </span>
              </span>
            </span>
          )}
          {leadTools}
          {toolsNav}
          {(!darwinDesktop || wide) && toggle}
        </div>
      )}

      {/* Second row: 工作区 / Bot Team only. */}
      {hasTeamSeat && viewSwitch}

      {/* The label fades before the hover/focus shortcut, including on translucent backgrounds. */}

      {/* Settings and footer actions stay mounted in their own column context,
          out of flow; the logo row's brand seat opens the settings trigger. */}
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
