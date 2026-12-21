// @vitest-environment jsdom
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, waitFor } from '@testing-library/react'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { apply, inject } from '../src/client/index.ts'
import { SETTINGS_PAGES_SECTION_ID } from '../src/client/SettingsPagesSection.tsx'

const CONTEXT = 'dsh-context' as MainPanelId
const FAVORITES = 'favorites' as MainPanelId
const TASK_CENTER = 'dsh-task-center' as MainPanelId
const runtimes = new Set<SlotTestRuntime>()

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })

afterEach(async () => {
  try {
    for (const runtime of runtimes) await runtime.dispose()
  } finally {
    runtimes.clear()
    cleanup()
    localStorage.clear()
  }
})

async function mountPanel(runtime: SlotTestRuntime, { id, label, order }: {
  id: MainPanelId
  label: string
  order?: number
}) {
  function Icon({ size }: PropsRuntime<'sidebar.panellist'>) {
    return (
      <span data-testid={`${id}-icon`}>
        <IconGlobeOutlineRegular size={size} />
      </span>
    )
  }
  function Body() { return <p>{label} content</p> }
  return runtime.mount({
    inject: ['slots'],
    apply(ctx: Context) {
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, Body))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id, label, ...(order === undefined ? {} : { order }),
      }, Icon))
    },
  })
}

async function bench() {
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
      ctx.effect(() => locale.register('common', { zh: commonZh, en: commonEn }), 'settings pages test: common locale')
      ctx.slots.installLocale(locale)
    },
  })
  await runtime.mount({ inject: [...inject], apply })
  await runtime.declare({
    sidebar: { kind: 'single', scope: 'root' },
    main: { kind: 'keyed', scope: 'root' },
    'settings.section': { kind: 'list', scope: 'root' },
    'settings.section.icon': { kind: 'list', scope: 'root' },
  })
  const close = vi.fn()
  const view = runtime.renderSlot('settings.section', { close }, { only: SETTINGS_PAGES_SECTION_ID })
  return { runtime, locale, layout, close, view }
}

describe('sidebar Settings pages section', () => {
  it('appears only while a moved panel is registered and disposes with it', async () => {
    const { runtime, view } = await bench()
    expect(runtime.slots.entries('settings.section')).toEqual([])
    expect(runtime.slots.entries('settings.section.icon')).toEqual([])

    const taskCentre = await mountPanel(runtime, { id: TASK_CENTER, label: 'Task centre' })
    await waitFor(() => {
      expect(runtime.slots.entries('sidebar.panellist').map(entry => entry.options.id)).toEqual([TASK_CENTER])
    })
    expect(runtime.slots.entries('settings.section')).toEqual([])
    await taskCentre.dispose()

    const context = await mountPanel(runtime, { id: CONTEXT, label: 'Context insight' })
    await waitFor(() => {
      expect(runtime.slots.entries('settings.section').map(entry => entry.options.id))
        .toEqual([SETTINGS_PAGES_SECTION_ID])
    })
    await waitFor(() => {
      expect(runtime.slots.entries('settings.section.icon').map(entry => entry.options.id))
        .toEqual([SETTINGS_PAGES_SECTION_ID])
    })
    await waitFor(() => { expect(view.view.getByRole('heading', { name: 'Pages' })).toBeTruthy() })
    expect(view.view.getByRole('button', { name: 'Context insight' })).toBeTruthy()

    await context.dispose()
    await waitFor(() => {
      expect(runtime.slots.entries('settings.section')).toEqual([])
      expect(runtime.slots.entries('settings.section.icon')).toEqual([])
    })
    expect(view.view.queryByRole('heading', { name: 'Pages' })).toBeNull()
  })

  it('lists the moved pages in fixed order and opens the panel after leaving settings', async () => {
    const { runtime, layout, close, view } = await bench()
    await mountPanel(runtime, { id: FAVORITES, label: 'Favorites', order: 10 })
    await mountPanel(runtime, { id: CONTEXT, label: 'Context insight', order: 20 })

    const context = await view.view.findByRole('button', { name: 'Context insight' })
    const favorites = view.view.getByRole('button', { name: 'Favorites' })
    expect([context.textContent, favorites.textContent]).toEqual(['Context insight', 'Favorites'])
    expect(context.compareDocumentPosition(favorites) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(context)
    expect(layout.selectPanel).toHaveBeenLastCalledWith(CONTEXT)
    expect(close).toHaveBeenCalledTimes(1)

    fireEvent.click(favorites)
    expect(layout.selectPanel).toHaveBeenLastCalledWith(FAVORITES)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('follows a locale switch for the section heading and panel labels', async () => {
    const { runtime, locale, view } = await bench()
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: CONTEXT }, () => <p>Context</p>))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: CONTEXT, label: () => locale.getSnapshot().active === 'zh' ? '上下文洞察' : 'Context insight',
        }, () => <span>icon</span>))
      },
    })
    await view.view.findByRole('button', { name: 'Context insight' })
    locale.setLocale('zh')
    await waitFor(() => {
      expect(view.view.getByRole('heading', { name: '页面' })).toBeTruthy()
      expect(view.view.getByRole('button', { name: '上下文洞察' })).toBeTruthy()
    })
  })
})
