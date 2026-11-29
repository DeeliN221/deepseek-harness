// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
/**
 * 常驻工具行（0.2.5+）：设置与成就的座位保持 parked，工具行代理点击；
 * 上下文洞察作为普通面板进入工具行；「更多」菜单与新建会话铅笔已移除；
 * 智能体团队视图渲染 `sidebar.teams`，且不把 bot-team 面板塞进主区域。
 */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { apply, inject } from '../src/client/index.ts'

const runtimes = new Set<SlotTestRuntime>()

afterEach(async () => {
  try {
    for (const runtime of runtimes) await runtime.dispose()
  } finally {
    runtimes.clear()
    cleanup()
    localStorage.clear()
  }
})

async function bench(collapsed = false) {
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
      ctx.effect(() => locale.register('common', { zh: commonZh, en: commonEn }), 'tools test: common locale')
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
        <aside>{renderSlot('sidebar', { collapsed, width: collapsed ? 56 : 360, drawer: false })}</aside>
        <main>{renderSlot('main', {}, { entryKey: activePanelId ?? 'conversation' })}</main>
      </>
    )
  }
  await runtime.root.declare({
    sidebar: { kind: 'single', scope: 'root' },
    main: { kind: 'keyed', scope: 'root' },
  }, Frame)
  await runtime.mount({ inject: [...inject], apply })
  const view = runtime.renderRoot()
  return { runtime, view, layout }
}

/** The logo-row tools nav, located by class so a locale switch cannot hide it. */
function strip(view: ReturnType<SlotTestRuntime['renderRoot']>) {
  const nav = view.container.querySelector<HTMLElement>('nav.dshsn-tools')
  if (nav === null) throw new Error('tools nav not rendered')
  return nav
}

/** Mount the parked seats and the team region a deployment's plugins would claim. */
async function mountSeats(runtime: SlotTestRuntime, on: {
  settings?: () => void
  footer?: () => void
  teams?: () => void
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
      ctx.slots.inject('sidebar.teams', () => ctx.slots.register({ name: 'sidebar.teams' }, () => (
        <p>Teams content</p>
      )))
    },
  })
}

describe('sidebar resident tool strip', () => {
  it('renders each parked tool only while its hole has a registrant', async () => {
    const { runtime, view } = await bench()
    const nav = strip(view)
    // No registrant for sidebar.settings / sidebar.footer.action yet: no tools.
    expect(within(nav).queryAllByRole('button')).toHaveLength(0)
    const seats = await mountSeats(runtime)
    await waitFor(() => {
      expect(within(nav).getAllByRole('button').map(button => button.getAttribute('aria-label')))
        .toEqual(['Achievements', 'Settings'])
    })
    // Disposing the registrants takes the tools back out with them.
    await seats.dispose()
    await waitFor(() => { expect(within(nav).queryAllByRole('button')).toHaveLength(0) })
  })

  it('drives the parked settings and achievements seats from resident buttons', async () => {
    const settings = vi.fn()
    const footer = vi.fn()
    const { runtime, view } = await bench()
    await mountSeats(runtime, { settings, footer })
    const nav = strip(view)
    // 工具行常驻按钮顺序：面板（无注册时为空）→ 成就 → 设置。
    expect(within(nav).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['Achievements', 'Settings'])
    fireEvent.click(within(nav).getByRole('button', { name: 'Achievements' }))
    expect(footer).toHaveBeenCalledTimes(1)
    fireEvent.click(within(nav).getByRole('button', { name: 'Settings' }))
    expect(settings).toHaveBeenCalledTimes(1)
    // 座位仍然挂载（parked）在侧栏根的不可见容器里，触发按钮就在其中。
    expect(view.container.querySelector('[data-slot="sidebar.settings"] button')).toBeTruthy()
  })

  it('keeps the more menu and the New-session pencil off the strip', async () => {
    const { runtime, view } = await bench()
    await mountSeats(runtime)
    const nav = strip(view)
    expect(view.queryByRole('button', { name: 'More' })).toBeNull()
    expect(view.container.querySelector('[data-dshsn-more]')).toBeNull()
    expect(view.container.querySelector('[data-dshsn-new-session]')).toBeNull()
    expect(nav.querySelector('[aria-haspopup="menu"]')).toBeNull()
  })

  it('orders registered panel icons ahead of the tools', async () => {
    const { runtime, view } = await bench()
    await mountSeats(runtime)
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'task-board', order: 20, label: 'Task board',
        }, () => null))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'task-board' }, () => (
          <p>Board content</p>
        )))
      },
    })
    expect(within(strip(view)).getAllByRole('button').map(button => button.getAttribute('aria-label')))
      .toEqual(['Task board', 'Achievements', 'Settings'])
  })

  it('renders the team region without selecting a panel', async () => {
    const { runtime, view, layout } = await bench()
    await mountSeats(runtime)
    fireEvent.click(view.getByRole('tab', { name: 'Agents' }))
    expect(view.getByText('Teams content')).toBeTruthy()
    // 主区域保持当前会话：团队视图只切换侧栏区域，不选任何面板。
    expect(view.getByText('Conversation content')).toBeTruthy()
    expect(layout.selectPanel).not.toHaveBeenCalled()
  })
})
