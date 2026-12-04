// @vitest-environment jsdom
/** The dock renders the accumulated review as a selectable, collapsible tree and runs the file-level actions. */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PendingChanges } from '../src/changes.ts'
import { pendingChangesUrl } from '../src/changes.ts'
import { PendingDock } from '../src/client/PendingDock.tsx'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)
type Props = Parameters<typeof PendingDock>[0]
const sessionId = brandString<SessionId>('s')

const pending: PendingChanges = {
  turns: [1, 2],
  files: [
    { path: 'packages/a/src/one.ts', display: 'packages/a/src/one.ts', status: 'modified' },
    { path: 'packages/a/src/two.ts', display: 'packages/a/src/two.ts', status: 'deleted' },
    { path: 'packages/b/three.ts', display: 'packages/b/three.ts', status: 'added' },
  ],
}

/** Props with a fixed pending state and recording callbacks. */
function props(state: PendingChanges | 'missing' | 'loading' | undefined) {
  const calls = {
    load: vi.fn(async () => {}),
    accept: vi.fn(async () => 0),
    revert: vi.fn(async () => ({ restored: [], kept: [], unsupported: [] })),
    acknowledge: vi.fn(async () => true),
  }
  const value: Props = {
    sessionId,
    usePending: (<T,>(select: (snapshot: Record<string, unknown>) => T): T => select({ [pendingChangesUrl(sessionId)]: state })) as Props['usePending'],
    t: makeTranslate(en),
    loadPending: calls.load,
    acceptPending: calls.accept,
    revertPending: calls.revert,
    acknowledgePending: calls.acknowledge,
  } as unknown as Props
  return { value, calls }
}

it('renders nothing while the Host serves no accumulated list', () => {
  for (const state of ['missing', 'loading', undefined] as const) {
    const { value } = props(state)
    const view = render(<PendingDock {...value} />)
    expect(view.container.firstChild).toBeNull()
    view.unmount()
  }
})

it('summarizes the list and expands into the directory tree', () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  expect(calls.load).toHaveBeenCalledWith(sessionId)
  expect(view.getByText('Unreviewed changes')).toBeTruthy()
  expect(view.getByText('3 files')).toBeTruthy()
  expect(view.getByText('1 deleted')).toBeTruthy()
  expect(view.queryByText('one.ts')).toBeNull()

  fireEvent.click(view.getByRole('button', { name: 'Expand' }))

  expect(view.getByText('packages/')).toBeTruthy()
  expect(view.getByText('one.ts')).toBeTruthy()
  // A directory shows how many files it holds below it.
  expect(view.getAllByText('2').length).toBeGreaterThan(0)
})

it('collapses a directory by its own control', () => {
  const { value } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))
  expect(view.getByText('one.ts')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'packages/a/src' }))
  expect(view.queryByText('one.ts')).toBeNull()
})

it('accepts and reverts the selected files and reports the selection', async () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))

  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByText('two.ts'))
  expect(view.getByText('2 selected')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'Accept selected' }))
  expect(calls.accept).toHaveBeenLastCalledWith(sessionId, ['packages/a/src/one.ts', 'packages/a/src/two.ts'])
  await waitFor(() => { expect(view.queryByText('2 selected')).toBeNull() })

  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByText('two.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Revert selected' }))
  expect(calls.revert).toHaveBeenLastCalledWith(sessionId, [0, 1])
  await waitFor(() => { expect(view.queryByText('2 selected')).toBeNull() })

  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
  expect(view.queryByText('1 selected')).toBeNull()
})

it('selects a whole directory, accepts everything, and marks the list reviewed', async () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))

  fireEvent.click(view.getByText('a/'))
  expect(view.getByText('2 selected')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(view.getByRole('button', { name: 'Accept all' }))
  expect(calls.accept).toHaveBeenLastCalledWith(sessionId)
  await waitFor(() => { expect(calls.load).toHaveBeenCalledTimes(2) })

  fireEvent.click(view.getByRole('button', { name: 'Mark reviewed' }))
  expect(calls.acknowledge).toHaveBeenLastCalledWith(sessionId)
  await waitFor(() => { expect(calls.load).toHaveBeenCalledTimes(3) })
})
