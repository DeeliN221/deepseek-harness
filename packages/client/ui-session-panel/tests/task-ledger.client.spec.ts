/** The Client task ledger follower publishes complete Host views and owns its stream lifetime. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectTaskLedgerView } from '@deepseek-ai/dsh-tool-session-control/types'
import { followTaskLedger } from '../src/client/task-ledger.ts'

const view = (title: string): ProjectTaskLedgerView => ({
  tasks: [{
    sessionId: 'child' as SessionId, parentSessionId: 'parent' as SessionId, title, cwd: '/project',
    status: 'running', attentionDismissed: false, steerCount: 0, updatedAt: 1,
  }],
})

describe('followTaskLedger', () => {
  it('publishes streamed views into the snapshot and disposes the stream with the plugin', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const accept = vi.fn()
    const dispose = vi.fn(async () => {})
    const streams: Array<{ value: ProjectTaskLedgerView; accept: () => void }> = [
      { value: view('First'), accept },
      { value: view('Second'), accept },
    ]
    const $stream = vi.fn((_options: { readonly name: string; readonly ended: () => Error }) => ({
      async *[Symbol.asyncIterator]() {
        for (const frame of streams) yield frame
      },
      dispose,
    }))
    ctx.provide('remote', { $stream } as never)
    ctx.provide('remote.projectTasks', { watch: vi.fn() } as never)
    const target = createSnapshotStore<ProjectTaskLedgerView>({ tasks: [] })
    const fiber = ctx.plugin((scope) => { followTaskLedger(scope, target) })
    await fiber.await()
    await vi.waitFor(() => { expect(target.getSnapshot().tasks[0]?.title).toBe('Second') })
    expect(accept).toHaveBeenCalledTimes(2)
    expect($stream).toHaveBeenCalledOnce()
    const options = $stream.mock.calls[0]?.[0]
    if (options === undefined) throw new Error('missing stream options')
    expect(options.name).toBe('Project task ledger')
    const ended = options.ended()
    expect((ended as Error & { code?: string }).code).toBe('gateway/carrier-lost')
    await fiber.dispose()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('stays empty while the projectTasks Remote namespace is absent', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    ctx.provide('remote', { $stream: vi.fn() } as never)
    const target = createSnapshotStore<ProjectTaskLedgerView>({ tasks: [] })
    const fiber = ctx.plugin((scope) => { followTaskLedger(scope, target) })
    await fiber.await()
    expect(target.getSnapshot().tasks).toEqual([])
  })

  it('ignores frames delivered after teardown and stops when the stream fails', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const lateAccept = vi.fn()
    let push: ((frame: { value: ProjectTaskLedgerView; accept: () => void }) => void) | undefined
    const dispose = vi.fn(async () => { push?.({ value: view('Late'), accept: lateAccept }) })
    const $stream = vi.fn((_options: { readonly name: string; readonly ended: () => Error }) => ({
      async *[Symbol.asyncIterator]() {
        yield { value: view('First'), accept: vi.fn() }
        yield await new Promise<{ value: ProjectTaskLedgerView; accept: () => void }>((resolve) => { push = resolve })
      },
      dispose,
    }))
    ctx.provide('remote', { $stream } as never)
    ctx.provide('remote.projectTasks', { watch: vi.fn() } as never)
    const target = createSnapshotStore<ProjectTaskLedgerView>({ tasks: [] })
    const fiber = ctx.plugin((scope) => { followTaskLedger(scope, target) })
    await fiber.await()
    await vi.waitFor(() => { expect(target.getSnapshot().tasks[0]?.title).toBe('First') })
    await fiber.dispose()
    expect(dispose).toHaveBeenCalledOnce()
    expect(lateAccept).not.toHaveBeenCalled()
    expect(target.getSnapshot().tasks[0]?.title).toBe('First')

    const failed = new Context()
    onTestFinished(() => failed.fiber.dispose())
    const info = vi.spyOn(failed.logger, 'info').mockImplementation(() => {})
    const failing = {
      async *[Symbol.asyncIterator]() { throw new Error('stream failed') },
      dispose: vi.fn(async () => {}),
    }
    failed.provide('remote', { $stream: vi.fn(() => failing) } as never)
    failed.provide('remote.projectTasks', { watch: vi.fn() } as never)
    const failedTarget = createSnapshotStore<ProjectTaskLedgerView>({ tasks: [] })
    const failedFiber = failed.plugin((scope) => { followTaskLedger(scope, failedTarget) })
    await failedFiber.await()
    await vi.waitFor(() => { expect(info).toHaveBeenCalled() })
    expect(failedTarget.getSnapshot().tasks).toEqual([])
  })
})
