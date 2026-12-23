// @vitest-environment jsdom
/** Task rows: catalog membership, durable ledger status, attention summary, and steering input. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatus, SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectTaskLedgerView, ProjectTaskStatus, ProjectTaskView } from '@deepseek-ai/dsh-tool-session-control/types'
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

function record(id: SessionId, over: Partial<ProjectTaskView> = {}): ProjectTaskView {
  return {
    sessionId: id, parentSessionId: parent, title: 'Check exports', cwd: '/projects/other', status: 'running',
    attentionDismissed: false, steerCount: 0, updatedAt: 100, ...over,
  }
}

function pending(over: { kind: string; toolName?: string }): SessionPendingInteraction {
  const base = { key: `pending-${over.kind}`, sessionId: child, kind: over.kind }
  return (over.toolName === undefined ? base : { ...base, toolName: over.toolName }) as SessionPendingInteraction
}

function mount(...rows: SessionSummary[]) {
  const catalog = createSnapshotStore(list(...rows))
  const statuses = createSnapshotStore<SessionStatusSnapshot>(new Map())
  const workspaces = createSnapshotStore<{ phase: 'ready' | 'pending'; archivedSessionIds: SessionId[] }>({ phase: 'ready', archivedSessionIds: [] })
  const ledger = createSnapshotStore<ProjectTaskLedgerView>({ tasks: [] })
  const openTask = vi.fn()
  const dismissOverlay = vi.fn()
  const steerTask = vi.fn(async (_id: SessionId, _text: string) => true)
  const dismissAttention = vi.fn(async (_ids: readonly SessionId[]) => true)
  const props = {
    sessionId: parent, presentation: 'overlay', dismissOverlay, openTask, steerTask, dismissAttention, t: makeTranslate(zh),
    useWorkspaces: bindSnapshotSelector(workspaces),
    useSessions: bindSnapshotSelector(catalog),
    useSessionStatus: bindSnapshotSelector(statuses),
    useTaskLedger: bindSnapshotSelector(ledger),
  } as TasksSectionProps
  const { container, rerender } = render(<TasksSection {...props} />)
  return {
    catalog, container, openTask, dismissOverlay, workspaces, ledger, statuses, steerTask, dismissAttention,
    switchTo: (id: SessionId) => { rerender(<TasksSection {...props} sessionId={id} />) },
    update: (status: SessionStatus, id: SessionId = child) => {
      act(() => { statuses.set(new Map(statuses.getSnapshot()).set(id, status)) })
    },
    setLedger: (...tasks: ProjectTaskView[]) => { act(() => { ledger.set({ tasks }) }) },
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
  expect(container.textContent).toBe('Check exports运行中补指令Older task空闲')
  fireEvent.click(screen.getByRole('button', { name: 'Check exports 运行中' }))
  expect(openTask).toHaveBeenCalledWith(child)
  expect(dismissOverlay).toHaveBeenCalledOnce()
  switchTo(child)
  expect(container.textContent).toBe('Nested运行中补指令')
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
  update({ ...idle, running: true, pendingInteraction: pending({ kind: 'question' }) })
  expect(container.textContent).toBe('Check exports等待回答问题需要处理')
  update({ ...idle, running: true, completionUnread: true, completionFailed: true })
  expect(container.textContent).toBe('Check exports运行中补指令')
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

it('shows durable ledger statuses and report detail ahead of live session state', () => {
  const { container, setLedger, update } = mount(task)
  update({ ...idle, running: true, completionFailed: true })
  const row = (): string | null | undefined => container.querySelector('[data-task-session-id="child"] button[data-row-part="body"]')?.textContent
  const cases: Array<[ProjectTaskStatus, string]> = [
    ['completed', '已完成'], ['dropped', '无需处理'], ['waiting', '等待触发'], ['ready', '等待审阅'],
    ['blocked', '已阻塞'], ['failed', '失败'], ['canceled', '已取消'],
    ['resumable', '可继续'], ['interrupted', '已中断'], ['lost', '已丢失'], ['running', '运行中'],
  ]
  for (const [status, label] of cases) {
    setLedger(record(child, { status }))
    expect(row()).toBe(`Check exports${label}`)
  }
  setLedger(record(child, { status: 'blocked', lastReport: { messageId: 'm1', turn: 2, reason: 'blocked' } }))
  expect(row()).toBe('Check exports上次报告：第 2 轮 · 已阻塞已阻塞')
  setLedger(record(child, { status: 'canceled', lastReport: { messageId: 'm2', turn: 0, reason: 'canceled' } }))
  expect(row()).toBe('Check exports上次报告：已取消已取消')
  setLedger(record(child, { status: 'completed', steerCount: 3 }))
  expect(row()).toBe('Check exports已补指令 3 次已完成')
  const reasons: Array<[string, string]> = [
    ['error', '失败'], ['failed', '失败'], ['aborted', '已取消'], ['interrupted', '已中断'], ['max-tokens', '达到上限'],
    ['waiting', '等待触发'], ['ready', '待审阅'], ['dropped', '无需处理'], ['custom', 'custom'],
  ]
  for (const [reason, label] of reasons) {
    setLedger(record(child, { status: 'completed', lastReport: { messageId: 'm', turn: 1, reason } }))
    expect(row()).toBe(`Check exports上次报告：第 1 轮 · ${label}已完成`)
  }
})

it('shows approval, plan review, question, and unknown pending interaction detail', () => {
  const { container, update } = mount(task)
  const row = (): string | null | undefined => container.querySelector('[data-task-session-id="child"] button[data-row-part="body"]')?.textContent
  for (const [pendingInteraction, detail] of [
    [pending({ kind: 'approval', toolName: 'shell' }), '等待审批：shell'],
    [pending({ kind: 'approval' }), '等待审批'],
    [pending({ kind: 'plan-review' }), '等待计划审阅'],
    [pending({ kind: 'question' }), '等待回答问题'],
    [pending({ kind: 'other' }), '等待处理'],
  ] as const) {
    update({ ...idle, running: true, pendingInteraction })
    expect(row()).toBe(`Check exports${detail}需要处理`)
  }
})

it('summarizes attention tasks, dismisses them together, and excludes dismissed or archived rows', async () => {
  const other = { ...task, id: 'other' as SessionId, title: 'Other task' }
  const { container, setLedger, dismissAttention, update } = mount(task, other)
  const blocked = record(child, { status: 'blocked' })
  const failed = record('other' as SessionId, { status: 'failed' })
  setLedger(blocked, failed)
  expect(screen.getByText('2 项需处理')).toBeTruthy()
  const dismiss = screen.getByRole('button', { name: '忽略' })
  const deferred = Promise.withResolvers<boolean>()
  dismissAttention.mockImplementationOnce(() => deferred.promise)
  fireEvent.click(dismiss)
  expect(dismissAttention).toHaveBeenCalledWith([child, 'other' as SessionId])
  expect((screen.getByRole('button', { name: '忽略中' }) as HTMLButtonElement).disabled).toBe(true)
  await act(async () => { deferred.resolve(true) })
  expect(screen.getByRole('button', { name: '忽略' })).toBeTruthy()
  setLedger(record(child, { status: 'blocked', attentionDismissed: true }), failed)
  expect(screen.getByText('1 项需处理')).toBeTruthy()
  // Pending interaction on a recorded task adds to the summary until its attention is dismissed.
  setLedger(blocked, failed)
  update({ ...idle, running: true, pendingInteraction: pending({ kind: 'approval', toolName: 'shell' }) })
  expect(screen.getByText('2 项需处理')).toBeTruthy()
  expect(container.textContent).toContain('等待审批：shell')
  await act(async () => {
    dismissAttention.mockRejectedValueOnce(new Error('refused'))
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
  })
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '忽略失败，请重试')
  await act(async () => {
    dismissAttention.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
  })
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '忽略失败，请重试')
})

it('excludes archived tasks from the attention summary', () => {
  const { workspaces, setLedger } = mount(task)
  setLedger(record(child, { status: 'blocked' }))
  expect(screen.getByText('1 项需处理')).toBeTruthy()
  act(() => { workspaces.set({ phase: 'ready', archivedSessionIds: [child] }) })
  expect(screen.queryByText('1 项需处理')).toBeNull()
})

it('shows an open worker question ahead of the status and includes it in attention', () => {
  const { container, setLedger, steerTask } = mount(task)
  setLedger(record(child, {
    status: 'blocked',
    question: { text: '用哪个环境验证？', at: 1 },
  }))
  expect(container.querySelector('[data-task-session-id="child"] button[data-row-part="body"]')?.textContent)
    .toBe('Check exports用哪个环境验证？等待回答')
  expect(screen.getByText('1 项需处理')).toBeTruthy()
  expect(screen.getByRole('button', { name: '给 Check exports 发补指令' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '给 Check exports 发补指令' }))
  fireEvent.change(screen.getByRole('textbox', { name: '给 Check exports 的补指令' }), { target: { value: '先在测试环境' } })
  fireEvent.submit(screen.getByRole('textbox', { name: '给 Check exports 的补指令' }).closest('form') as HTMLFormElement)
  expect(steerTask).toHaveBeenCalledWith(child, '先在测试环境')
})

it('opens an inline steering form for running tasks and sends through the task action', async () => {
  const { setLedger, steerTask } = mount(task)
  setLedger(record(child, { status: 'running' }))
  const toggle = screen.getByRole('button', { name: '给 Check exports 发补指令' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  const input = screen.getByRole('textbox', { name: '给 Check exports 的补指令' })
  expect(document.activeElement).toBe(input)
  const send = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement
  expect(send.disabled).toBe(true)
  fireEvent.change(input, { target: { value: '  重点检查导出数量  ' } })
  expect(send.disabled).toBe(false)
  await act(async () => { fireEvent.click(send) })
  expect(steerTask).toHaveBeenCalledExactlyOnceWith(child, '重点检查导出数量')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
})

it('submits once while busy, ignores blank submits, and toggles the form closed', async () => {
  const { setLedger, steerTask } = mount(task)
  setLedger(record(child, { status: 'running' }))
  const toggle = screen.getByRole('button', { name: '给 Check exports 发补指令' })
  fireEvent.click(toggle)
  const form = screen.getByRole('textbox', { name: '给 Check exports 的补指令' }).closest('form') as HTMLFormElement
  fireEvent.submit(form)
  expect(steerTask).not.toHaveBeenCalled()
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'a' })
  fireEvent.click(toggle)
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(toggle)
  const input = screen.getByRole('textbox', { name: '给 Check exports 的补指令' })
  const deferred = Promise.withResolvers<boolean>()
  steerTask.mockImplementationOnce(() => deferred.promise)
  fireEvent.change(input, { target: { value: '继续' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(screen.getByRole('button', { name: '发送中' }).hasAttribute('disabled')).toBe(true)
  fireEvent.submit(form)
  expect(steerTask).toHaveBeenCalledTimes(1)
  await act(async () => { deferred.resolve(true) })
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('shows a failure when steering rejects', async () => {
  const { setLedger, steerTask } = mount(task)
  setLedger(record(child, { status: 'running' }))
  steerTask.mockRejectedValueOnce(new Error('down'))
  fireEvent.click(screen.getByRole('button', { name: '给 Check exports 发补指令' }))
  fireEvent.change(screen.getByRole('textbox', { name: '给 Check exports 的补指令' }), { target: { value: '继续' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送' })) })
  expect(screen.getByRole('alert').textContent).toBe('发送失败，请重试')
})

it('keeps the draft and shows a failure when steering is refused, and closes on Escape', async () => {
  const { setLedger, steerTask } = mount(task)
  setLedger(record(child, { status: 'running' }))
  steerTask.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('button', { name: '给 Check exports 发补指令' }))
  const input = screen.getByRole('textbox', { name: '给 Check exports 的补指令' })
  fireEvent.change(input, { target: { value: '继续' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送' })) })
  expect(screen.getByRole('alert').textContent).toBe('发送失败，请重试')
  expect((input as HTMLInputElement).value).toBe('继续')
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByRole('button', { name: '给 Check exports 发补指令' }).getAttribute('aria-expanded')).toBe('false')
})

it('offers steering for available tasks that can be continued or answered', () => {
  const { setLedger, workspaces } = mount(task)
  for (const status of ['completed', 'dropped', 'canceled', 'interrupted', 'lost'] as const) {
    setLedger(record(child, { status }))
    expect(screen.queryByRole('button', { name: '给 Check exports 发补指令' })).toBeNull()
  }
  for (const status of ['running', 'waiting', 'ready', 'blocked', 'failed'] as const) {
    setLedger(record(child, { status }))
    expect(screen.getByRole('button', { name: '给 Check exports 发补指令' })).toBeTruthy()
  }
  setLedger(record(child, { status: 'running' }))
  act(() => { workspaces.set({ phase: 'ready', archivedSessionIds: [child] }) })
  expect(screen.queryByRole('button', { name: '给 Check exports 发补指令' })).toBeNull()
})

it('keeps narrow-panel and focus affordances in the task stylesheet', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../src/client/TasksSection.module.css'), 'utf8')
  expect(css).toContain('--dsw-alias-state-warn-tertiary')
  expect(css).toContain('--dsw-alias-state-warn-label')
  expect(css).toContain('.attentionDismiss:focus-visible')
  expect(css).toContain('.steerToggle:focus-visible')
  expect(css).toContain('.steerSend:focus-visible')
  expect(css).toContain('flex-wrap: wrap')
  expect(css).toContain('min-width: 0')
})
