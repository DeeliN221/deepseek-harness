// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
/**
 * The sidebar's logo row draws the resident entries (成就 → 上下文洞察) in front
 * of the Plugins launcher and the remaining tool strip behind it, plus the
 * settings seat. This suite covers dynamic membership, selection, locale
 * refresh, disposal, analytics, the row's DOM order and its arrow-key walk
 * through the production slot renderer.
 */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsRenderSlots, PropsRuntime, SlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TrackProductEvent } from '@deepseek-ai/dsh-client-product-analytics/client'
import { apply, inject } from '../src/client/index.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'sidebar-panel-test': 'alpha'
  }
}

/** Strip member the shell draws in its logo row. */
const TASK_CENTER = 'dsh-task-center' as MainPanelId
/** Second strip member, registered later by these specs. */
const TASK_BOARD = 'task-board' as MainPanelId
const PLUGINS = 'plugins' as MainPanelId
/** Resident entry in front of the Plugins launcher (上下文洞察). */
const CONTEXT = 'dsh-context' as MainPanelId
const runtimes = new Set<SlotTestRuntime>()
// jsdom has no scrollIntoView; the row reveals a focused launcher with it.
const scrollIntoView = vi.fn()

beforeEach(() => { Element.prototype.scrollIntoView = scrollIntoView })

afterEach(async () => {
  try {
    for (const runtime of runtimes) await runtime.dispose()
  } finally {
    runtimes.clear()
    cleanup()
    localStorage.clear()
    scrollIntoView.mockClear()
  }
})

async function bench(collapsed = false, track?: TrackProductEvent) {
  const runtime = await SlotTestRuntime.create()
  runtimes.add(runtime)
  const locale = new LocaleRuntime(runtime.ctx)
  locale.setLocale('en')
  const layout = {
    panelInfo: runtime.panelInfo,
    beginNavigation: vi.fn(() => new AbortController().signal),
    toggleSidebar: vi.fn(),
    selectPanel: vi.fn((activePanelId: MainPanelId | null) => { runtime.panelInfo.set({ activePanelId }) }),
    openRightbar: vi.fn(),
    closeRightbar: vi.fn(),
  } satisfies ILayout
  await runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.provide('shortcuts', { catalog: createSnapshotStore([]) } as never)
      ctx.provide('layout', layout)
      ctx.provide('uiWorkspace', { startSession: vi.fn() } as never)
      ctx.provide('locale', locale)
      if (track !== undefined) ctx.provide('productAnalytics', { track } as never)
      ctx.effect(() => locale.register('common', { zh: commonZh, en: commonEn }), 'panel test: common locale')
      ctx.effect(() => locale.register('sidebar-panel-test', {
        zh: { alpha: '甲面板' }, en: { alpha: 'Alpha panel' },
      }), 'panel test: panel locale')
      ctx.slots.installLocale(locale)
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'conversation' }, () => (
        <p>Conversation content</p>
      )))
    },
  })
  function Frame({ usePanelInfo, renderSlot }: PropsRuntime<'root'> & PropsRenderSlots<'sidebar' | 'main'>) {
    const activePanelId = usePanelInfo(info => info.activePanelId)
    return (
      <>
        <aside>{renderSlot('sidebar', { collapsed, width: collapsed ? 56 : 300, drawer: false, animating: false })}</aside>
        <main>{renderSlot('main', {}, { entryKey: activePanelId ?? 'conversation' })}</main>
      </>
    )
  }
  await runtime.root.declare({
    sidebar: { kind: 'single', scope: 'root' },
    main: { kind: 'keyed', scope: 'root' },
  }, Frame)
  const sidebar = await runtime.mount({ inject: [...inject], apply })
  const view = runtime.renderRoot()
  return { runtime, locale, layout, sidebar, view }
}

interface TestPanel {
  id: MainPanelId
  heading: string
  order?: number
  label?: SlotLabel
}

async function mountPanel(runtime: SlotTestRuntime, { heading, ...metadata }: TestPanel) {
  function Icon({ size, active }: PropsRuntime<'sidebar.panellist'>) {
    return (
      <span data-testid={`${metadata.id}-icon`} data-active={active}>
        <IconGlobeOutlineRegular size={size} />
      </span>
    )
  }
  function Body() {
    return (
      <section>
        <h1>{heading}</h1>
        <input aria-label={`${heading} input`} />
        <button type="button">{heading} action</button>
      </section>
    )
  }
  return runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: metadata.id }, Body))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', ...metadata }, Icon))
    },
  })
}

/** Both strip members: the tasks centre first, the board second. */
async function mountStrip(runtime: SlotTestRuntime, locale: LocaleRuntime) {
  const t = locale.bind('sidebar-panel-test')
  const centre = await mountPanel(runtime, { id: TASK_CENTER, heading: 'Tasks content', label: () => t('alpha'), order: 20 })
  const board = await mountPanel(runtime, { id: TASK_BOARD, heading: 'Board content', label: 'Task board', order: 10 })
  return { centre, board }
}

/** The logo-row tools nav, located by class so a locale switch cannot hide it. */
function strip(view: ReturnType<SlotTestRuntime['renderRoot']>) {
  const nav = view.container.querySelector<HTMLElement>('nav.dshsn-tools')
  if (nav === null) throw new Error('tools nav not rendered')
  return nav
}

/** The resident group in front of the Plugins launcher (成就 + 上下文洞察). */
function lead(view: ReturnType<SlotTestRuntime['renderRoot']>) {
  const group = view.container.querySelector<HTMLElement>('.dshsn-lead')
  if (group === null) throw new Error('lead group not rendered')
  return group
}

/** The single top row that carries every logo-row launcher. */
function logoRow(view: ReturnType<SlotTestRuntime['renderRoot']>) {
  const row = view.container.querySelector<HTMLElement>('[data-window-drag]')
  if (row === null) throw new Error('logo row not rendered')
  return row
}

/**
 * The row's launcher order, as a screen reader walks it: tool ids, panel ids
 * and the Plugins launcher, left to right. The collapse toggle and the status
 * icons are not launchers and stay out.
 * @param view - rendered root.
 * @returns one identity per launcher button, in DOM order.
 */
function launcherOrder(view: ReturnType<SlotTestRuntime['renderRoot']>) {
  return [...logoRow(view).querySelectorAll<HTMLElement>('button')]
    .map(button => button.getAttribute('data-dshsn-tool')
      ?? button.getAttribute('data-dshsn-panel')
      ?? (button.hasAttribute('data-dshsn-plugins') ? PLUGINS : null))
    .filter((id): id is string => id !== null)
}

/**
 * Mount the parked seats a deployment's plugins claim: the settings seat and
 * the achievements footer action (list seat). Every entry is optional so a
 * spec can assert the row before and after a registrant appears.
 * @param runtime - slot test runtime.
 * @param on - click handlers for the seat triggers.
 * @returns the mounted registration, disposable as one unit.
 */
async function mountSeats(runtime: SlotTestRuntime, on: {
  settings?: () => void
  footer?: () => void
} = {}) {
  return runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('sidebar.settings', () => ctx.slots.register({ name: 'sidebar.settings' }, () => (
        <button type="button" aria-label="Settings seat" onClick={on.settings}>gear</button>
      )))
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action', id: 'achievements',
      }, () => <button type="button" aria-label="Achievements seat" onClick={on.footer}>trophy</button>))
    },
  })
}

/**
 * Mount the browsing region a deployment fills `sidebar.workspaces` with — the
 * one hole whose section header can carry the shell's leading control.
 * @param runtime - slot test runtime.
 * @returns the mounted registration, disposable as one unit.
 */
async function mountSection(runtime: SlotTestRuntime) {
  function Section({ wide, headerLeading }: PropsRuntime<'sidebar.workspaces'>) {
    return (
      <div data-testid="workspaces">
        {wide && headerLeading !== undefined && (
          <header data-testid="section-header">{headerLeading()}</header>
        )}
      </div>
    )
  }
  return runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({ name: 'sidebar.workspaces' }, Section))
    },
  })
}

describe('sidebar fixed tool strip', () => {
  it('renders no panel rows and no More menu, and keeps a panel body reachable by selection', async () => {
    const { runtime, view } = await bench()
    // No panel and no seat registrant yet: no launcher at all.
    expect(within(strip(view)).queryAllByRole('button')).toHaveLength(0)
    expect(view.container.querySelector('.dshsn-lead')).toBeNull()
    // The settings seat itself stays mounted (parked) even while unoccupied.
    expect(view.container.querySelector('[data-slot="sidebar.settings"]')).not.toBeNull()
    expect(view.queryByRole('menu')).toBeNull()
    expect(view.queryByRole('button', { name: 'More' })).toBeNull()
    expect(view.getByText('Conversation content')).toBeTruthy()

    const panel = await mountPanel(runtime, { id: TASK_CENTER, heading: 'Tasks content', label: 'Alpha panel' })
    const button = await within(strip(view)).findByRole('button', { name: 'Alpha panel' })
    fireEvent.click(button)
    expect(view.getByRole('heading', { name: 'Tasks content' })).toBeTruthy()
    expect(runtime.slots.entries('main').map(entry => entry.options.key)).toEqual(['conversation', TASK_CENTER])
    await panel.dispose()
    await waitFor(() => { expect(within(strip(view)).queryByRole('button', { name: 'Alpha panel' })).toBeNull() })
  })

  it.each([false, true])('renders the strip members as icons with collapsed=%s', async (collapsed) => {
    const { runtime, locale, view } = await bench(collapsed)
    await mountStrip(runtime, locale)
    const nav = strip(view)
    const icons = within(nav).getAllByRole('button')
    // Registration order wins over the strip's declaration order.
    expect(icons.map(icon => icon.getAttribute('aria-label'))).toEqual(['Task board', 'Alpha panel'])
    expect(icons.map(icon => icon.getAttribute('data-dshsn-panel'))).toEqual([TASK_BOARD, TASK_CENTER])
    for (const [id, label] of [[TASK_BOARD, 'Task board'], [TASK_CENTER, 'Alpha panel']] as const) {
      const icon = within(nav).getByRole('button', { name: label })
      expect(icon.getAttribute('aria-current')).toBeNull()
      // The label lives in the accessible name only: the row is icon-only.
      expect(icon.textContent).toBe('')
      // These two are in the animated glyph set, so the stamped identity is
      // the SVG's; a third-party panel keeps its own icon component instead.
      expect(icon.querySelector('svg')?.getAttribute('data-dsh-panel-entry')).toBe(id)
    }
  })

  it('selects the panel behind an icon and keeps a repeated selection active', async () => {
    const { runtime, locale, layout, view } = await bench()
    await mountStrip(runtime, locale)
    const nav = strip(view)
    const centre = within(nav).getByRole('button', { name: 'Alpha panel' })
    const board = within(nav).getByRole('button', { name: 'Task board' })
    fireEvent.click(centre)
    expect(layout.selectPanel).toHaveBeenLastCalledWith(TASK_CENTER)
    expect(runtime.panelInfo.getSnapshot()).toEqual({ activePanelId: TASK_CENTER })
    expect(centre.getAttribute('aria-current')).toBe('page')
    expect(board.getAttribute('aria-current')).toBeNull()
    expect(view.getByRole('heading', { name: 'Tasks content' })).toBeTruthy()

    fireEvent.click(centre)
    expect(layout.selectPanel).toHaveBeenLastCalledWith(TASK_CENTER)
    expect(centre.getAttribute('aria-current')).toBe('page')

    fireEvent.click(board)
    expect(layout.selectPanel).toHaveBeenLastCalledWith(TASK_BOARD)
    expect(centre.getAttribute('aria-current')).toBeNull()
    expect(board.getAttribute('aria-current')).toBe('page')
    expect(view.queryByRole('heading', { name: 'Tasks content' })).toBeNull()
    expect(view.getByRole('heading', { name: 'Board content' })).toBeTruthy()
  })

  it('refreshes a locale label without re-registering the icon', async () => {
    const { runtime, locale, view } = await bench()
    await mountStrip(runtime, locale)
    const entries = runtime.slots.entries('sidebar.panellist')
    act(() => { locale.setLocale('zh') })
    await waitFor(() => {
      expect(within(strip(view)).getByRole('button', { name: '甲面板' }).getAttribute('data-dshsn-panel')).toBe(TASK_CENTER)
    })
    // A plain label stays as registered.
    expect(within(strip(view)).getByRole('button', { name: 'Task board' })).toBeTruthy()
    expect(runtime.slots.entries('sidebar.panellist')).toBe(entries)
  })

  it('removes only the disposed panel icon', async () => {
    const { runtime, locale, view } = await bench()
    const { centre } = await mountStrip(runtime, locale)
    expect(within(strip(view)).getAllByRole('button')).toHaveLength(2)
    await centre.dispose()
    await waitFor(() => {
      expect(within(strip(view)).queryByRole('button', { name: 'Alpha panel' })).toBeNull()
    })
    expect(within(strip(view)).getAllByRole('button').map(icon => icon.getAttribute('data-dshsn-panel')))
      .toEqual([TASK_BOARD])
    expect(runtime.slots.entries('main').map(entry => entry.options.key)).toEqual(['conversation', TASK_BOARD])
  })

  it('disposes the sidebar while retaining independently owned main panel bodies', async () => {
    const { runtime, locale, sidebar, view } = await bench()
    await mountStrip(runtime, locale)
    fireEvent.click(within(strip(view)).getByRole('button', { name: 'Alpha panel' }))
    await sidebar.dispose()
    expect(view.queryByRole('navigation', { name: 'Global panels' })).toBeNull()
    expect(runtime.slots.spec('sidebar.panellist')).toBeUndefined()
    expect(runtime.slots.entries('sidebar.panellist')).toEqual([])
    // The panel body is owned by its own registration, not by the sidebar.
    expect(view.getByRole('heading', { name: 'Tasks content' })).toBeTruthy()
    await runtime.mount({ inject: [...inject], apply })
    const restored = await within(strip(view)).findByRole('button', { name: 'Alpha panel' })
    expect(restored.getAttribute('aria-current')).toBe('page')
    // Remounting restores both strip members in the shell's order ranking.
    expect(runtime.slots.entries('sidebar.panellist').map(entry => entry.options.id)).toEqual([TASK_BOARD, TASK_CENTER])
  })

  it('shows the Plugins launcher in the logo row without joining the strip', async () => {
    const { runtime, view } = await bench()
    await mountPanel(runtime, { id: PLUGINS, heading: 'Plugins content', label: 'Plugins' })
    const plugins = await view.findByRole('button', { name: 'Plugins' })
    expect(plugins.getAttribute('data-dshsn-panel')).toBeNull()
    expect(within(strip(view)).queryByRole('button', { name: 'Plugins' })).toBeNull()
  })
})

describe('sidebar logo row layout', () => {
  it.each([false, true])(
    'orders 成就 → 上下文洞察 → 插件 → 工具行 in the logo row (collapsed=%s)',
    async (collapsed) => {
      const { runtime, locale, view } = await bench(collapsed)
      await mountStrip(runtime, locale)
      await mountPanel(runtime, { id: CONTEXT, heading: 'Context content', label: 'Context insight', order: 30 })
      await mountPanel(runtime, { id: PLUGINS, heading: 'Plugins content', label: 'Plugins' })
      await mountSeats(runtime)

      // 2026-11-30 user requirement: the two resident entries sit to the LEFT of
      // the Plugins tab, and the settings seat stays last.
      expect(launcherOrder(view)).toEqual([
        'achievements', CONTEXT, PLUGINS, TASK_BOARD, TASK_CENTER, 'settings',
      ])
      // The resident group is exactly those two, in that order.
      expect(within(lead(view)).getAllByRole('button').map(button => button.getAttribute('aria-label')))
        .toEqual(['Achievements', 'Context insight'])
      // …and neither of them joins the scrollable strip behind the Plugins tab.
      expect([...strip(view).querySelectorAll('[data-dshsn-panel]')].map(node => node.getAttribute('data-dshsn-panel')))
        .toEqual([TASK_BOARD, TASK_CENTER])
      // The Plugins launcher keeps its own identity: a logo-row button, not a strip row.
      const plugins = within(logoRow(view)).getByRole('button', { name: 'Plugins' })
      expect(plugins.hasAttribute('data-dshsn-plugins')).toBe(true)
      expect(plugins.getAttribute('data-dshsn-panel')).toBeNull()
    },
  )

  it('renders the achievements entry only while the footer-action seat has a registrant', async () => {
    const footer = vi.fn()
    const { runtime, view } = await bench()
    await mountPanel(runtime, { id: CONTEXT, heading: 'Context content', label: 'Context insight' })
    // No footer-action registrant: the achievements entry is not drawn at all.
    expect(view.container.querySelector('[data-dshsn-tool="achievements"]')).toBeNull()
    expect(within(lead(view)).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['Context insight'])

    const seats = await mountSeats(runtime, { footer })
    await waitFor(() => {
      expect(within(lead(view)).getAllByRole('button').map(button => button.getAttribute('aria-label')))
        .toEqual(['Achievements', 'Context insight'])
    })
    // The resident entry proxies the parked seat's own trigger.
    fireEvent.click(within(lead(view)).getByRole('button', { name: 'Achievements' }))
    expect(footer).toHaveBeenCalledTimes(1)

    // Disposing the registrant takes the entry back out with it.
    await seats.dispose()
    await waitFor(() => {
      expect(view.container.querySelector('[data-dshsn-tool="achievements"]')).toBeNull()
    })
    expect(within(lead(view)).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['Context insight'])
  })

  it('walks the whole row with the arrow keys, across the lead group and the strip', async () => {
    const { runtime, locale, view } = await bench()
    await mountStrip(runtime, locale)
    await mountPanel(runtime, { id: CONTEXT, heading: 'Context content', label: 'Context insight', order: 30 })

    const context = within(lead(view)).getByRole('button', { name: 'Context insight' })
    const board = within(strip(view)).getByRole('button', { name: 'Task board' })
    const centre = within(strip(view)).getByRole('button', { name: 'Alpha panel' })

    context.focus()
    fireEvent.keyDown(context, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(board)
    // The Plugins launcher is not a global-panel row, so the walk skips it.
    fireEvent.keyDown(board, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(centre)
    // The end of the row keeps focus where it is.
    fireEvent.keyDown(centre, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(centre)
    fireEvent.keyDown(centre, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(board)
    fireEvent.keyDown(board, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(context)
    fireEvent.keyDown(context, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(context)
    // A focused launcher reveals itself in the row's scroller.
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  })

  it('hands the settings entry to the browsing region header once that hole is filled', async () => {
    const { runtime, view } = await bench()
    await mountSeats(runtime)
    // No browsing region yet: the strip keeps the gear, so it stays reachable.
    expect(within(strip(view)).getByRole('button', { name: 'Settings' })).toBeTruthy()

    await mountSection(runtime)
    const header = await view.findByTestId('section-header')
    // 2026-12-01 user requirement: the gear sits in the section header row
    // (beside search) and leaves the logo row, which cannot fit it on a phone.
    await waitFor(() => {
      expect(within(header).getByRole('button', { name: 'Settings' })).toBeTruthy()
    })
    expect(within(strip(view)).queryByRole('button', { name: 'Settings' })).toBeNull()
    expect(launcherOrder(view)).not.toContain('settings')
    // The parked seat keeps its own trigger: the header button only proxies it.
    expect(view.container.querySelector('[data-slot="sidebar.settings"]')).not.toBeNull()
  })

  it('keeps the settings entry in the rail strip while the region is mounted', async () => {
    const { runtime, view } = await bench(true)
    await mountSeats(runtime)
    await mountSection(runtime)
    // The rail has no section header, so the strip must keep carrying the gear.
    await waitFor(() => {
      expect(within(strip(view)).getByRole('button', { name: 'Settings' })).toBeTruthy()
    })
    expect(view.queryByTestId('section-header')).toBeNull()
  })
})

describe('sidebar view tabs', () => {
  const BOT_TEAM = 'bot-team' as MainPanelId

  it('keeps the second row to two view tabs and returns to the conversation from a tool', async () => {
    const { runtime, locale, layout, view } = await bench()
    await mountStrip(runtime, locale)
    await mountPanel(runtime, { id: CONTEXT, heading: 'Context content', label: 'Context', order: 30 })
    await mountPanel(runtime, { id: BOT_TEAM, heading: 'Bot Team content', label: 'Bot Team', order: 40 })

    // The resident context entry sits in the lead group; the strip keeps the
    // two tool panels, and the Bot Team panel is never a tool row.
    expect([...strip(view).querySelectorAll('[data-dshsn-panel]')].map(node => node.getAttribute('data-dshsn-panel')))
      .toEqual([TASK_BOARD, TASK_CENTER])
    expect(within(lead(view)).getByRole('button', { name: 'Context' })).toBeTruthy()

    const tabs = view.getAllByRole('tab')
    expect(tabs.map(tab => tab.textContent)).toEqual(['Workspace', 'Agents'])
    expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])

    // Selecting a tool does not touch the sidebar view: the view is the
    // region below, the panel is the main area.
    fireEvent.click(within(strip(view)).getByRole('button', { name: 'Alpha panel' }))
    expect(layout.selectPanel).toHaveBeenLastCalledWith(TASK_CENTER)
    expect(view.getAllByRole('tab').map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])

    // The team view keeps the main area on the selected panel.
    fireEvent.click(view.getByRole('tab', { name: 'Agents' }))
    expect(layout.selectPanel.mock.calls).toEqual([[TASK_CENTER]])
    expect(view.getAllByRole('tab').map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true'])
    expect(view.getByRole('heading', { name: 'Tasks content' })).toBeTruthy()

    // The workspace tab clears the panel and returns to the Conversation.
    fireEvent.click(view.getByRole('tab', { name: 'Workspace' }))
    expect(layout.selectPanel).toHaveBeenLastCalledWith(null)
    expect(view.getAllByRole('tab').map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false'])
    expect(view.getByText('Conversation content')).toBeTruthy()
  })

  it('clears a selected panel on the way back to the workspace view only', async () => {
    const { runtime, locale, layout, view } = await bench()
    await mountStrip(runtime, locale)
    // No panel selected yet: switching views is a region switch only.
    fireEvent.click(view.getByRole('tab', { name: 'Agents' }))
    fireEvent.click(view.getByRole('tab', { name: 'Workspace' }))
    expect(layout.selectPanel).not.toHaveBeenCalled()
    // A selected panel is cleared when the workspace view comes back.
    fireEvent.click(within(strip(view)).getByRole('button', { name: 'Alpha panel' }))
    fireEvent.click(view.getByRole('tab', { name: 'Agents' }))
    expect(layout.selectPanel).toHaveBeenLastCalledWith(TASK_CENTER)
    fireEvent.click(view.getByRole('tab', { name: 'Workspace' }))
    expect(layout.selectPanel).toHaveBeenLastCalledWith(null)
  })

  it('keeps the strip in the logo row when the column is the 56px rail', async () => {
    const { runtime, locale, view } = await bench(true)
    await mountStrip(runtime, locale)
    const nav = strip(view)
    // The stable wrapper stays in the logo row so the settings seat remains mounted.
    expect(nav.closest('[data-window-drag]')).not.toBeNull()
    expect(nav.querySelector('[data-dshsn-panel]')).not.toBeNull()
    // The 工作区 / Agents switch is a second-row tab, never a rail strip row.
    expect(within(nav).queryAllByRole('tab')).toHaveLength(0)
    expect(view.getAllByRole('tab')).toHaveLength(2)
    // The settings seat keeps its parked home; the strip proxies it.
    expect(view.container.querySelector('[data-slot="sidebar.settings"]')).not.toBeNull()
  })
})

describe('sidebar entry click analytics', () => {
  it('reports the Plugins launcher and leaves strip icons unreported', async () => {
    const track = vi.fn<TrackProductEvent>()
    const { runtime, locale, layout, view } = await bench(false, track)
    await mountStrip(runtime, locale)
    await mountPanel(runtime, { id: PLUGINS, heading: 'Plugins content', label: 'Plugins' })
    fireEvent.click(await view.findByRole('button', { name: 'Plugins' }))
    for (const name of ['Alpha panel', 'Task board']) {
      fireEvent.click(within(strip(view)).getByRole('button', { name }))
    }
    expect(track.mock.calls).toEqual([['sidebar_menu_click', { menu_name: 'plugin', position: 'sidebar' }]])
    expect(layout.selectPanel.mock.calls).toEqual([[PLUGINS], [TASK_CENTER], [TASK_BOARD]])
    expect(track.mock.invocationCallOrder[0]).toBeLessThan(layout.selectPanel.mock.invocationCallOrder[0]!)
  })
})

/** Trailing content that names the row state it receives; its visible count is decorative and its text describes the row. */
function Count({ wide, active }: PropsRuntime<'sidebar.panellist.trailing'>) {
  return (
    <span data-testid="count" data-wide={wide} data-active={active}>
      <span aria-hidden="true">{wide ? '6' : '•'}</span>
      <span>6 waiting</span>
    </span>
  )
}

async function mountCount(runtime: SlotTestRuntime, id: MainPanelId) {
  return runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({ name: 'sidebar.panellist.trailing', id }, Count))
    },
  })
}

describe('sidebar panel trailing content', () => {
  it('shows a panel registration in its own row only, describing the row button, and follows the selection', async () => {
    const { runtime, locale, view } = await bench()
    // Only the whitelisted strip panels get a launcher, so the trailing content rides dsh-task-center.
    await mountStrip(runtime, locale)
    await mountCount(runtime, TASK_CENTER)

    const alpha = await view.findByRole('button', { name: 'Alpha panel' })
    const beta = view.getByRole('button', { name: 'Task board' })
    expect(alpha.getAttribute('aria-describedby')).not.toBeNull()
    const described = document.getElementById(alpha.getAttribute('aria-describedby') ?? '')
    expect(described?.textContent).toBe('66 waiting')
    expect(within(described as HTMLElement).getByTestId('count').dataset).toMatchObject({ wide: 'true', active: 'false' })
    expect(document.getElementById(beta.getAttribute('aria-describedby') ?? '')?.textContent).toBe('')
    expect(view.getAllByTestId('count')).toHaveLength(1)
    // The content sits inside the row button after its title; the slot wrappers are inline spans, so nesting stays valid.
    expect(alpha.contains(described)).toBe(true)
    // The fork's rail row is icon + trailing content; the panel title is the row button's name.
    expect(alpha.getAttribute('aria-label')).toBe('Alpha panel')
    expect(described?.previousElementSibling?.getAttribute('class')).toBe('dshsn-glyph')
    expect(alpha.lastElementChild).toBe(described)
    const wrappers = [...(described?.querySelectorAll('[data-slot]') ?? [])]
    expect(wrappers.length).toBeGreaterThan(0)
    expect(wrappers.every(wrapper => wrapper.tagName === 'SPAN')).toBe(true)
    expect(described?.querySelector('div')).toBeNull()

    fireEvent.click(alpha)
    await waitFor(() => { expect(view.getByTestId('count').dataset.active).toBe('true') })
  })

  it('tells the collapsed rail it is not wide', async () => {
    const { runtime, locale, view } = await bench(true)
    await mountStrip(runtime, locale)
    await mountCount(runtime, TASK_BOARD)

    await waitFor(() => { expect(view.getByTestId('count').dataset.wide).toBe('false') })
  })

  it('removes the content when its registering fiber is disposed', async () => {
    const { runtime, locale, view } = await bench()
    await mountStrip(runtime, locale)
    const count = await mountCount(runtime, TASK_CENTER)
    await view.findByTestId('count')

    await act(async () => { await count.dispose() })
    expect(view.queryByTestId('count')).toBeNull()
    expect(view.getByRole('button', { name: 'Alpha panel' })).toBeTruthy()
  })
})
