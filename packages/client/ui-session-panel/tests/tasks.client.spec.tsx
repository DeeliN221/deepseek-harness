// @vitest-environment jsdom
/** Task rows follow the global Session catalog and the live status table independently. */
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TasksSection } from '../src/client/TasksSection.tsx'
import { zh } from '../src/client/locales.ts'
import type { TasksSectionProps } from '../src/client/slots.ts'

const parent = 'parent' as SessionId
const child = 'child' as SessionId
const task: SessionSummary = {
  id: child, title: 'Check exports', displayTitle: 'Check exports', parentId: parent, origin: 'task',
  cwd: '/projects/other', running: true, retainedBy: {}, blank: false, updatedAt: 12345,
}
const idle: SessionStatus = { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }

function list(...rows: SessionSummary[]): SessionListState {
  return { ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase: 'ready', projectionsBySession: {} }
}

function mount(...rows: SessionSummary[]) {
  const catalog = createSnapshotStore(list(...rows))
  const statuses = createSnapshotStore<SessionStatusSnapshot>(new Map())
  const workspaces = createSnapshotStore<{ phase: 'ready' | 'pending'; archivedSessionIds: SessionId[] }>({ phase: 'ready', archivedSessionIds: [] })
  const openTask = vi.fn()
  const dismissOverlay = vi.fn()
  const props = {
    sessionId: parent, presentation: 'overlay', dismissOverlay, openTask, t: makeTranslate(zh),
    useWorkspaces: bindSnapshotSelector(workspaces),
    useSessions: bindSnapshotSelector(catalog), useSessionStatus: bindSnapshotSelector(statuses),
  } as TasksSectionProps
  const { container, rerender } = render(<TasksSection {...props} />)
  return {
    catalog, container, openTask, dismissOverlay, workspaces,
    switchTo: (id: SessionId) => { rerender(<TasksSection {...props} sessionId={id} />) },
    update: (status: SessionStatus) => { act(() => { statuses.set(new Map([[child, status]])) }) },
  }
}

afterEach(cleanup)

it('shows only direct tasks across workspaces, including older rows, and opens the exact Session', () => {
  const base = { displayTitle: 'Other', running: false, retainedBy: {}, blank: false, updatedAt: 10 }
  const nested = { ...task, id: 'nested' as SessionId, title: 'Nested', parentId: child }
  const other = { ...task, id: 'other' as SessionId, title: 'Another parent', parentId: 'other-parent' as SessionId }
  const { container, catalog, openTask, dismissOverlay, switchTo } = mount(
    { ...base, id: 'fork' as SessionId, parentId: parent }, { ...base, id: 'orphan' as SessionId, origin: 'task' }, nested, other,
    { ...task, id: 'agent' as SessionId, origin: 'subagent' }, { ...task, id: 'side' as SessionId, origin: 'side' },
  )
  expect(container.firstChild).toBeNull()
  const historical = { ...task, id: 'old' as SessionId, title: 'Older task', updatedAt: 1, cwd: '/projects/current', running: false }
  act(() => { catalog.set(list(task, historical, nested, other)) })
  expect(container.textContent).toBe('Check exports运行中Older task空闲')
  fireEvent.click(screen.getByRole('button', { name: 'Check exports 运行中' }))
  expect(openTask).toHaveBeenCalledWith(child)
  expect(dismissOverlay).toHaveBeenCalledOnce()
  switchTo(child)
  expect(container.textContent).toBe('Nested运行中')
  act(() => { catalog.set(list(task)) })
  expect(container.firstChild).toBeNull()
})

it('preserves the parent while archive status loads or the task is archived, then allows navigation after restore', () => {
  const { workspaces, openTask, dismissOverlay } = mount(task)
  act(() => { workspaces.set({ phase: 'pending', archivedSessionIds: [] }) })
  expect(screen.getByRole('button').hasAttribute('disabled')).toBe(true)
  act(() => { workspaces.set({ phase: 'ready', archivedSessionIds: [child] }) })
  const archived = screen.getByRole('button', { name: 'Check exports 已归档' })
  expect(archived.hasAttribute('disabled')).toBe(true)
  fireEvent.click(archived)
  expect(openTask).not.toHaveBeenCalled()
  expect(dismissOverlay).not.toHaveBeenCalled()
  act(() => { workspaces.set({ phase: 'ready', archivedSessionIds: [] }) })
  fireEvent.click(screen.getByRole('button', { name: 'Check exports 运行中' }))
  expect(openTask).toHaveBeenCalledExactlyOnceWith(child)
})

it('tracks renames, pending interaction, live running state and failure without treating read marks as success', () => {
  const { catalog, container, update } = mount(task)
  update({ ...idle, running: true, pendingInteraction: { sessionId: child } as SessionPendingInteraction })
  expect(container.textContent).toBe('Check exports需要处理')
  update({ ...idle, running: true, completionUnread: true, completionFailed: true })
  expect(container.textContent).toBe('Check exports运行中')
  update({ ...idle, completionUnread: true, completionFailed: true })
  expect(container.textContent).toBe('Check exports失败')
  update(idle)
  expect(container.textContent).toBe('Check exports空闲')
  update({ ...idle, completionUnread: true })
  expect(container.textContent).toBe('Check exports空闲')
  act(() => { catalog.set(list({ ...task, title: 'Recheck exports' })) })
  expect(screen.getByRole('button').title).toBe('Recheck exports')
  act(() => { catalog.set(list({ ...task, title: '  ', displayTitle: 'other' })) })
  expect(container.textContent).toBe('未命名任务空闲')
})
