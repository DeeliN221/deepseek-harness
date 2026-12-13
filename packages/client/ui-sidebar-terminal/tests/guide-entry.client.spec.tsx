// @vitest-environment jsdom
/** The guide card's default-shell caption and its shell menu. */
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { TerminalShell } from '@deepseek-ai/dsh-api-terminal-controller/types'
import { TerminalGuideEntry, type TerminalGuideEntryProps } from '../src/client/TerminalGuideEntry.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const bash: TerminalShell = { path: '/bin/bash', name: 'bash', args: ['-i'], platform: 'posix' }
const powershell: TerminalShell = { path: '/mnt/c/powershell.exe', name: 'powershell.exe', args: ['-NoLogo'], platform: 'windows' }
const cmd: TerminalShell = { path: '/mnt/c/cmd.exe', name: 'cmd.exe', args: [], platform: 'windows' }

type Dictionary = typeof en

function mount(shells: readonly TerminalShell[], dictionary: Dictionary = en) {
  const openTab = vi.fn()
  const close = vi.fn()
  const view = render(<TerminalGuideEntry {...{
    entryId: 'new',
    kind: 'terminal',
    title: 'title',
    description: 'description',
    useTabInfo: () => ({ tab: { actions: { openTab, close } } }),
    useCatalog: (select: (entries: readonly { id: string; keys: readonly string[]; aria?: string }[]) => unknown) =>
      select([{ id: 'terminal.new', keys: ['⌃', '`'], aria: 'Control+Backquote' }]),
    shells: async () => shells,
    t: makeTranslate(dictionary),
  } as unknown as TerminalGuideEntryProps} />)
  return { view, openTab, close }
}

const card = (): HTMLElement => document.querySelector('[data-sidebar-right-guide-entry="terminal"]') as HTMLElement

it('starts the default shell from the card and captions which one it is', async () => {
  const { openTab, close } = mount([powershell, bash])
  await waitFor(() => { expect(screen.getByText('Default: powershell.exe')).toBeTruthy() })
  card().click()
  expect(openTab).toHaveBeenCalledWith('terminal', { replaceTab: true })
  expect(close).toHaveBeenCalledOnce()
})

it('lists the discovered shells by platform and starts the chosen one for that terminal only', async () => {
  const { openTab } = mount([powershell, cmd, bash])
  await waitFor(() => { expect(screen.getByText('Default: powershell.exe')).toBeTruthy() })
  screen.getByRole('button', { name: en.shellMenu }).click()
  expect(await screen.findByText('Windows')).toBeTruthy()
  expect(screen.getByText('WSL')).toBeTruthy()
  screen.getByRole('menuitem', { name: 'bash' }).click()
  expect(openTab).toHaveBeenCalledWith('terminal', { replaceTab: true, params: { shellPath: '/bin/bash' } })
})

it('offers no shell menu while only one shell is discovered', async () => {
  mount([bash])
  await waitFor(() => { expect(screen.getByText('Default: bash')).toBeTruthy() })
  expect(screen.queryByRole('button', { name: en.shellMenu })).toBeNull()
})

it('starts the default shell when discovery fails and localizes the caption', async () => {
  const openTab = vi.fn()
  render(<TerminalGuideEntry {...{
    entryId: 'new',
    kind: 'terminal',
    title: 'title',
    description: 'description',
    useTabInfo: () => ({ tab: { actions: { openTab, close: vi.fn() } } }),
    useCatalog: (select: (entries: readonly { id: string; keys: readonly string[] }[]) => unknown) => select([]),
    shells: async () => { throw new Error('discovery failed') },
    t: makeTranslate(zh),
  } as unknown as TerminalGuideEntryProps} />)
  await waitFor(() => { expect(screen.getByText('description')).toBeTruthy() })
  card().click()
  expect(openTab).toHaveBeenCalledWith('terminal', { replaceTab: true })
})
