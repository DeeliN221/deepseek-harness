// @vitest-environment jsdom
/** The dock renders the accumulated review as a selectable, collapsible tree and runs the file-level actions. */
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PendingChanges, PendingRestoreOutcome } from '../src/changes.ts'
import { pendingChangesOf, pendingChangesUrl, pendingUndoUrl } from '../src/changes.ts'
import { PendingDock } from '../src/client/PendingDock.tsx'
import { PendingStore } from '../src/client/pending-store.ts'
import { en } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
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

const emptyOutcome: PendingRestoreOutcome = { restored: [], kept: [], unsupported: [] }

/** Props with a fixed pending state and recording callbacks; `read` re-reads the state on each render. */
function props(state: PendingChanges | 'missing' | 'loading' | undefined, read?: () => PendingChanges | 'missing' | 'loading' | undefined) {
  const calls = {
    load: vi.fn(async () => {}),
    accept: vi.fn(async () => 0),
    revert: vi.fn(async (_sessionId: SessionId, _indexes?: readonly number[]) => emptyOutcome),
    undo: vi.fn(async (_sessionId: SessionId) => emptyOutcome),
    acknowledge: vi.fn(async () => true),
  }
  const value: Props = {
    sessionId,
    usePending: (<T,>(select: (snapshot: Record<string, unknown>) => T): T => select({ [pendingChangesUrl(sessionId)]: read?.() ?? state })) as Props['usePending'],
    t: makeTranslate(en),
    loadPending: calls.load,
    acceptPending: calls.accept,
    revertPending: calls.revert,
    undoPending: calls.undo,
    acknowledgePending: calls.acknowledge,
  } as unknown as Props
  return { value, calls }
}

/** The dialog the revert confirmation opens, scoped so its actions never collide with the bar's. */
function confirmation(view: ReturnType<typeof render>) {
  return within(view.getByRole('dialog'))
}

/** Tick the acknowledgement and confirm, which is the only path that writes files back. */
function confirmRevert(view: ReturnType<typeof render>): void {
  fireEvent.click(view.getByRole('checkbox'))
  fireEvent.click(confirmation(view).getByRole('button', { name: 'Revert' }))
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

it('accepts the selected files and reports the selection', async () => {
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
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
  expect(view.queryByText('1 selected')).toBeNull()
})

it('asks before reverting the selected files, then reverts them', async () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))

  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByText('two.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Revert selected' }))

  // The dialog carries the count and states that the file contents are written back.
  expect(view.getByRole('dialog').getAttribute('aria-label')).toBe('Revert 2 files?')
  expect(confirmation(view).getByText(/written back/)).toBeTruthy()
  expect(calls.revert).not.toHaveBeenCalled()

  confirmRevert(view)
  await waitFor(() => { expect(calls.revert).toHaveBeenLastCalledWith(sessionId, [0, 1]) })
  await waitFor(() => { expect(view.queryByText('2 selected')).toBeNull() })
})

it('sends nothing when the revert confirmation is kept, and nothing before it is confirmed', () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))

  // Reverting the whole list is asked about too, with every file counted.
  fireEvent.click(view.getByRole('button', { name: 'Revert all' }))
  expect(view.getByRole('dialog').getAttribute('aria-label')).toBe('Revert 3 files?')
  fireEvent.click(confirmation(view).getByRole('button', { name: 'Keep files' }))
  expect(view.queryByRole('dialog')).toBeNull()
  expect(calls.revert).not.toHaveBeenCalled()

  // An acknowledgement alone is not a revert either.
  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Revert selected' }))
  fireEvent.click(view.getByRole('checkbox'))
  expect(calls.revert).not.toHaveBeenCalled()
  expect(calls.load).toHaveBeenCalledTimes(1)
})

it('reverts everything without indexes once the reader confirms', async () => {
  const { value, calls } = props(pending)
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Revert all' }))
  confirmRevert(view)
  await waitFor(() => { expect(calls.revert).toHaveBeenLastCalledWith(sessionId, undefined) })
})

it('reports what a revert wrote back, kept, and skipped, and lists those files on demand', async () => {
  const { value, calls } = props(pending)
  calls.revert.mockResolvedValueOnce({
    restored: ['packages/a/src/one.ts'],
    kept: ['packages/a/src/two.ts'],
    unsupported: ['packages/b/three.ts'],
  })
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))
  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Revert selected' }))
  confirmRevert(view)

  // One compact line names the three outcomes, then explains why files were kept or skipped.
  await waitFor(() => { expect(view.getByText('Reverted 1 · Kept 1 · Skipped 1')).toBeTruthy() })
  expect(view.getByText(/changed again before the revert, so they were not overwritten/)).toBeTruthy()
  expect(view.getByText(/binary, too large, or unreadable, so nothing was written back/)).toBeTruthy()
  expect(view.queryByText('packages/a/src/two.ts')).toBeNull()

  const files = view.getByRole('button', { name: 'Show files' })
  expect(files.getAttribute('title')).toContain('packages/a/src/two.ts')
  fireEvent.click(files)
  expect(view.getByText('packages/a/src/two.ts')).toBeTruthy()
  expect(view.getByText('packages/b/three.ts')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Hide files' }))
  expect(view.queryByText('packages/a/src/two.ts')).toBeNull()

  // The outcome can be dismissed without touching the list.
  fireEvent.click(view.getByRole('button', { name: 'Dismiss revert result' }))
  expect(view.queryByText('Reverted 1 · Kept 1 · Skipped 1')).toBeNull()
})

it('keeps reporting the outcome after the last pending file leaves the list', async () => {
  const listed: { current: PendingChanges | 'missing' } = { current: pending }
  const { value, calls } = props(pending, () => listed.current)
  calls.revert.mockImplementationOnce(async () => {
    // The Host consumed the only selected change, so its next read serves nothing pending.
    listed.current = 'missing'
    return { restored: ['packages/a/src/one.ts'], kept: [], unsupported: [] }
  })
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Expand' }))
  fireEvent.click(view.getByText('one.ts'))
  fireEvent.click(view.getByRole('button', { name: 'Revert selected' }))
  confirmRevert(view)
  await waitFor(() => { expect(view.getByText('Reverted 1 · Kept 0 · Skipped 0')).toBeTruthy() })
  expect(view.getByText('Unreviewed changes')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Dismiss revert result' }))
  expect(view.container.firstChild).toBeNull()
})

it('offers the undo only when the pending payload advertises one, and calls it', async () => {
  const withoutUndo = props(pending)
  const plain = render(<PendingDock {...withoutUndo.value} />)
  expect(plain.queryByRole('button', { name: 'Undo last revert' })).toBeNull()
  plain.unmount()

  const { value, calls } = props({ ...pending, undo: { available: true, files: ['packages/a/src/one.ts'] } })
  const view = render(<PendingDock {...value} />)
  fireEvent.click(view.getByRole('button', { name: 'Undo last revert' }))
  await waitFor(() => { expect(calls.undo).toHaveBeenCalledWith(sessionId) })
  await waitFor(() => { expect(calls.load).toHaveBeenCalledTimes(2) })
})

it('keeps the dock when the payload offers an undo and lists no pending file', () => {
  const { value } = props({ turns: [1], files: [], undo: { available: true, files: ['packages/a/src/one.ts'] } })
  const view = render(<PendingDock {...value} />)
  expect(view.getByRole('button', { name: 'Undo last revert' })).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Expand' })).toBeTruthy()
})

it('accepts an emptied list that still advertises an undo, and offers that undo', async () => {
  const emptied: PendingChanges = { turns: [], files: [], undo: { available: true, files: ['packages/a/src/one.ts'] } }
  // The store's decode decides what is a well-formed payload, so read it through the real route shape.
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => emptied })))
  const store = new PendingStore()
  await store.load(sessionId)
  const state = store.state.getSnapshot()[pendingChangesUrl(sessionId)]
  expect(state).toEqual(emptied)
  await store.dispose()
  vi.unstubAllGlobals()

  // Acknowledging every turn leaves no turn listed, yet the Service still advertises the undo it serves.
  const view = render(<PendingDock {...props(state as PendingChanges).value} />)
  expect(view.getByText('Unreviewed changes')).toBeTruthy()
  expect(view.getByRole('button', { name: 'Undo last revert' })).toBeTruthy()
  // The tolerance is tied to the undo: an emptied list without one stays malformed, and turns stay positive.
  expect(pendingChangesOf({ turns: [], files: [] })).toBeUndefined()
  expect(pendingChangesOf({ turns: [-1], files: [], undo: { available: true, files: [] } })).toBeUndefined()
})

it('posts the undo to the pending undo route and returns the restore-shaped answer', async () => {
  const outcome: PendingRestoreOutcome = { restored: ['packages/a/src/one.ts'], kept: ['packages/a/src/two.ts'], unsupported: [] }
  const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => outcome }))
  vi.stubGlobal('fetch', fetchMock)
  const store = new PendingStore()
  await expect(store.undo(sessionId)).resolves.toEqual(outcome)
  expect(pendingUndoUrl(sessionId)).toBe('api/changes.pending.undo?sessionId=s')
  expect(fetchMock).toHaveBeenCalledWith('api/changes.pending.undo?sessionId=s', { method: 'POST' })
  await store.dispose()
})

it('treats a Host without the undo route as offering none', async () => {
  const fetchMock = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }))
  vi.stubGlobal('fetch', fetchMock)
  const store = new PendingStore()
  await expect(store.undo(sessionId)).rejects.toThrow('pending undo failed: 404')
  await store.dispose()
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
