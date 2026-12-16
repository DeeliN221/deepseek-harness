/** The change summary route and the changed-file and common-folder native opens over the Host-served summaries. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile, mkdir, realpath, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import type { SessionEventReadRequest } from '@deepseek-ai/dsh-session-query'
import type { WorkspaceChangedFile, WorkspaceChangesSummary, WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as deliverables from '../src/index.ts'
import {
  changedFileUrl, changesDiffUrl, changesSummaryUrl, CHANGES_DIFF_PATH, CHANGES_OPEN_PATH, CHANGED_FILES_PATH, isChangedFile, isChangesDiff,
  isChangesEvent, isChangesSummary, isPendingChanges, isPendingFile, isPendingRestoreOutcome, PENDING_ACCEPT_PATH, PENDING_ACKNOWLEDGE_PATH,
  PENDING_CHANGES_PATH, PENDING_DIFF_PATH, PENDING_RESTORE_PATH, PENDING_UNDO_PATH, pendingAcceptUrl, pendingAcknowledgeUrl,
  pendingChangesOf, pendingChangesUrl, pendingDiffUrl, pendingRestoreUrl, pendingUndoOf, pendingUndoUrl,
} from '../src/changes.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.restoreAllMocks()
})

const changed = (path: string, display = path): WorkspaceChangedFile => ({ path, display, added: 1, deleted: 0 })

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-changes-open-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(join(cwd, 'src', 'lib'), { recursive: true })
  await writeFile(join(cwd, 'src', 'lib', 'a.ts'), 'a')
  await writeFile(join(cwd, 'src', 'b.ts'), 'b')
  const outside = join(root, 'outside.txt')
  await writeFile(outside, 'outside')
  const data: WorkspaceChangesSummary = {
    turn: 1, cwd, total: 3, added: 3, deleted: 0, snapshot: { before: 'a'.repeat(40), after: 'b'.repeat(40) },
    files: [changed('src/lib/a.ts'), changed('src/b.ts'), changed(outside, '~/outside.txt')],
  }
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LocalFileSystem, { cwd })
  ctx.provide('sandboxPolicy', { workspaceRoot: cwd } as never)
  await ctx.plugin({
    inject: ['fs', 'sandboxPolicy'],
    apply: (scope) => {
      new WorkspaceFiles(scope, {
        maxBytes: 1024,
        maxFileBytes: 1024,
        maxLines: 100,
        maxEntries: 100,
        search: { maxResults: 100, maxEntries: 1000, graceMs: 3000, timeoutMs: 30000, stderrMaxBytes: 65536 },
      })
    },
  })
  const readEvent = vi.fn(async (_request: SessionEventReadRequest) => {
    throw new SessionQueryError('missing', 'SESSION_QUERY_EVENT_NOT_FOUND')
  })
  const session = {
    id: 'owner', seq: 10, inheritedEventCount: 0, readEvents: vi.fn(async (_from: number, _to: number): Promise<object[]> => []),
  }
  const agent = { session, status: 'idle', ctx: { get: () => ({ get: () => cwd }) } }
  const getAgent = vi.fn((id: SessionId) => id === 'owner' ? agent : undefined)
  ctx.provide('agents', { get: getAgent } as never)
  ctx.provide('sessionQuery', { readEvent } as never)
  const summary = vi.fn((sessionId: SessionId, seq: number) => sessionId === 'owner' && seq === 9 ? data : undefined)
  const comparison: WorkspaceFileDiff = {
    kind: 'text', path: 'src/lib/a.ts', display: 'src/lib/a.ts', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  }
  const diff = vi.fn(async (sessionId: SessionId, seq: number, index: number, _signal: AbortSignal) =>
    sessionId === 'owner' && seq === 9 && index === 0 ? comparison : undefined)
  const pendingData = {
    turns: [1, 2],
    files: [
      { path: 'src/lib/a.ts', display: 'src/lib/a.ts', status: 'deleted' }, { path: 'src/b.ts', display: 'src/b.ts', status: 'modified' },
    ],
  }
  const pending = vi.fn((sessionId: SessionId) => sessionId === 'owner' ? pendingData : undefined)
  const pendingDiff = vi.fn(async (sessionId: SessionId, index: number, _signal: AbortSignal) =>
    sessionId === 'owner' && index === 0 ? comparison : undefined)
  const acknowledge = vi.fn((sessionId: SessionId) => sessionId === 'owner')
  const acceptPending = vi.fn((sessionId: SessionId, paths?: readonly string[]) => sessionId === 'owner' ? paths?.length ?? 0 : 0)
  const restoreOutcome = { restored: ['src/b.ts'], kept: [], unsupported: [] }
  const restorePending = vi.fn(async (sessionId: SessionId, _indexes: readonly number[] | undefined,
    _options: { force?: boolean }, _signal: AbortSignal) => sessionId === 'owner' ? restoreOutcome : undefined)
  const undoRestore = vi.fn(async (sessionId: SessionId, _signal: AbortSignal) => sessionId === 'owner' ? restoreOutcome : undefined)
  const history = vi.fn(async (): Promise<WorkspaceFileDiff | { kind: 'unavailable'; reason: 'summary-only' }> =>
    ({ kind: 'unavailable', reason: 'summary-only' }))
  ctx.provide('workspaceChanges', Object.assign({ summary, diff, history, pending, pendingDiff, acknowledge, acceptPending, restorePending }, { undoRestore }))
  const opener = vi.spyOn(ctx.desktopFiles, 'open').mockResolvedValue({ opened: true })
  const applications = vi.spyOn(ctx.desktopFiles, 'applications')
    .mockResolvedValue([{ id: 'player', name: 'Player', default: true, icon: null }])
  const desktop = vi.spyOn(ctx.desktopFiles, 'hostDesktop').mockReturnValue({ name: 'desktop', available: true, fileManager: 'finder' })
  new ConnectionAuthentication(ctx)
  const connection = new HostConnectionService(ctx, [])
  await ctx.plugin(deliverables)
  const handler = connection.createSharedFetchHandler('/api')
  const open = (query = '?sessionId=owner&seq=9&index=0') => handler.fetch(new Request(`http://localhost${CHANGES_OPEN_PATH}${query}`, { method: 'POST' }), connection.browserPeer)
  const read = (query = '?sessionId=owner&seq=9') => handler.fetch(new Request(`http://localhost${CHANGED_FILES_PATH}${query}`), connection.browserPeer)
  const compare = (query = '?sessionId=owner&seq=9&index=0') => handler.fetch(new Request(`http://localhost${CHANGES_DIFF_PATH}${query}`), connection.browserPeer)
  const readPending = (query = '?sessionId=owner') => handler.fetch(new Request(`http://localhost${PENDING_CHANGES_PATH}${query}`), connection.browserPeer)
  const comparePending = (query = '?sessionId=owner&index=0') => handler.fetch(new Request(`http://localhost${PENDING_DIFF_PATH}${query}`), connection.browserPeer)
  const acknowledgePending = (query = '?sessionId=owner') => handler.fetch(new Request(`http://localhost${PENDING_ACKNOWLEDGE_PATH}${query}`, { method: 'POST' }), connection.browserPeer)
  const acceptFiles = (query = '?sessionId=owner&path=src%2Fb.ts') => handler.fetch(new Request(`http://localhost${PENDING_ACCEPT_PATH}${query}`, { method: 'POST' }), connection.browserPeer)
  const restoreFiles = (query = '?sessionId=owner&index=0') => handler.fetch(new Request(`http://localhost${PENDING_RESTORE_PATH}${query}`, { method: 'POST' }), connection.browserPeer)
  const undoRestoreFiles = (query = '?sessionId=owner') => handler.fetch(new Request(`http://localhost${PENDING_UNDO_PATH}${query}`, { method: 'POST' }), connection.browserPeer)
  return {
    agent, getAgent, history,
    browserPeer: connection.browserPeer, handler, applications, root, cwd, ctx, data, readEvent, open, read, compare, comparison, diff,
    desktop, opener, outside, summary, pendingData, readPending, comparePending, acknowledgePending, acknowledge, acceptFiles, restoreFiles,
    restoreOutcome, acceptPending, restorePending, undoRestore, undoRestoreFiles,
  }
}

describe('change summary route', () => {
  it('exposes saved comparisons only for an owned, listed change in the loaded Session', async () => {
    const { data, compare, diff, history, agent } = await fixture()
    diff.mockResolvedValue(undefined)
    const event = { seq: 9, time: 1234, type: 'workspace/changes', data: { turn: 1, summary: data } }
    agent.session.readEvents.mockResolvedValue([event])
    expect(await (await compare('?sessionId=other&seq=9&index=0')).json()).toMatchObject({ reason: 'session' })
    expect(await (await compare('?sessionId=owner&seq=9&index=3')).json()).toMatchObject({ reason: 'index' })
    agent.session.inheritedEventCount = 10
    expect(await (await compare()).json()).toMatchObject({ reason: 'event' })
    agent.session.inheritedEventCount = 0
    expect(history).not.toHaveBeenCalled()
    expect((await compare()).status).toBe(200)
    expect(history).toHaveBeenCalledWith('owner', event, 0, expect.any(AbortSignal))
  })

  it('reads a saved comparison when the temporary snapshot fails, without using it to check current lines', async () => {
    const { data, compare, diff, history, agent, comparison } = await fixture()
    diff.mockRejectedValue(new Error('temporary snapshot read failed'))
    history.mockResolvedValue(comparison)
    agent.session.readEvents.mockResolvedValue([{ seq: 9, time: 1234, type: 'workspace/changes', data: { turn: 1, summary: data } }])
    expect(await (await compare()).json()).toEqual(comparison)
    expect((await compare('?sessionId=owner&seq=9&index=0&lines=1')).status).toBe(500)
    expect(history).toHaveBeenCalledTimes(1)
  })

  it('reads one owned change event after restart and checks only unique additions still in place', async () => {
    const { read, data, summary, compare, diff, agent, cwd, open, opener } = await fixture()
    summary.mockReturnValue(undefined)
    diff.mockResolvedValue(undefined)
    const path = 'src/lib/a.ts'
    const hash = createHash('sha256').update(JSON.stringify([path, 1, 'a'])).digest('base64url')
    const event = { seq: 9, type: 'workspace/changes', data: { turn: 1, summary: data, additions: [[0, 1, hash]] } }
    agent.session.readEvents.mockResolvedValue([event])
    const response = await read()
    expect(await response.json()).toEqual({ turn: 1, cwd, total: 3, added: 3, deleted: 0, files: data.files, recordedLines: [[1], [], []] })
    expect(agent.session.readEvents).toHaveBeenCalledWith(9, 10)
    expect(await (await compare()).json()).toEqual({ kind: 'unavailable', reason: 'summary-only' })
    const check = () => open('?sessionId=owner&seq=9&index=0&action=check')
    expect((await check()).status).toBe(204)
    const lines = async (): Promise<unknown> => (await compare('?sessionId=owner&seq=9&index=0&lines=1')).json()
    expect(await lines()).toEqual([1])
    for (const content of ['b', 'b\na', 'a\na']) {
      await writeFile(join(cwd, path), content)
      expect(await lines()).toEqual([])
    }
    await writeFile(join(cwd, path), 'a')
    agent.status = 'running'
    expect((await check()).status).toBe(409)
    expect(await lines()).toEqual([])
    agent.status = 'idle'
    expect((await open()).status).toBe(404)
    expect(opener).not.toHaveBeenCalled()
    agent.session.readEvents.mockResolvedValue([{ ...event, data: { turn: 1, summary: data } }])
    expect((await read()).status).toBe(200)
    expect(await lines()).toEqual([])
    for (const invalid of [{ ...event, seq: 8 }, { ...event, type: 'other' }, { ...event, data: { turn: 2, summary: data } }]) {
      agent.session.readEvents.mockResolvedValue([invalid])
      expect((await read()).status).toBe(404)
    }
    agent.session.readEvents.mockClear().mockResolvedValue([event])
    agent.session.inheritedEventCount = 10
    expect((await read()).status).toBe(404)
    expect(await lines()).toEqual([])
    expect(agent.session.readEvents).not.toHaveBeenCalled()
  })

  it('serves the Host-held summary with the directory its paths are relative to, and 404 once it is gone', async () => {
    const { read, data, summary, cwd } = await fixture()
    expect(changesSummaryUrl(brandString<SessionId>('owner'), 9)).toBe('api/changes.summary?sessionId=owner&seq=9')
    const response = await read()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    // The snapshot ids stay on the Host.
    expect(await response.json()).toEqual({ turn: 1, cwd, total: 3, added: 3, deleted: 0, files: data.files })
    expect((await read('?sessionId=owner&seq=8')).status).toBe(404)
    expect((await read('?sessionId=other&seq=9')).status).toBe(404)
    for (const bad of ['', '?seq=9', '?sessionId=owner', '?sessionId=owner&seq=x', '?sessionId=owner&seq=1.5']) {
      expect((await read(bad)).status).toBe(400)
    }
    expect(summary).toHaveBeenCalledTimes(3)
  })
})

describe('change comparison route', () => {
  it('returns only unchanged unique line numbers and rereads the working copy on every check', async () => {
    const { compare, comparison, cwd, agent, outside, data, ctx } = await fixture()
    const file = join(cwd, 'src/lib/a.ts')
    const check = () => compare('?sessionId=owner&seq=9&index=0&lines=1')
    comparison.hunks[0]!.lines = ['-a', ' keep', '+b', '+c', '+', '+d', '+d']
    comparison.hunks[0]!.oldLines = 2
    comparison.hunks[0]!.newLines = 6
    await writeFile(file, 'keep\nb\nc\n\nd\nd\n')
    expect(await (await check()).json()).toEqual([2, 3])
    await writeFile(file, 'keep\nmanual edit\nc\n')
    expect(await (await check()).json()).toEqual([3])
    for (const content of ['keep\n b\n  c', 'insert\nkeep\nb\nc', 'keep\nb\nc\nb\nc', 'keep\nb\nc\n\0']) {
      await writeFile(file, content)
      expect(await (await check()).json()).toEqual([])
    }
    await writeFile(file, 'changed\nb\nc')
    comparison.hunks[0]!.lines[1] = ' b'
    expect(await (await check()).json()).toEqual([3])
    await writeFile(file, 'keep\nb\nc\n' + 'x'.repeat(1024))
    expect((await check()).ok).toBe(false)
    const reads = vi.spyOn(ctx.workspaceFiles, 'readBytes')
    agent.status = 'running'
    expect(await (await check()).json()).toEqual([])
    agent.status = 'idle'
    comparison.coarse = true
    expect(await (await check()).json()).toEqual([])
    comparison.coarse = false
    comparison.path = outside
    data.files[0] = changed(outside)
    expect(await (await check()).json()).toEqual([])
    expect(reads).not.toHaveBeenCalled()
  })

  it('serves the Host-computed comparison, 404 once it is gone, and 500 when the read fails', async () => {
    const { compare, comparison, diff } = await fixture()
    expect(changesDiffUrl(brandString<SessionId>('owner'), 9, 0)).toBe('api/changes.diff?sessionId=owner&seq=9&index=0')
    const response = await compare()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(comparison)
    expect(diff).toHaveBeenLastCalledWith('owner', 9, 0, expect.any(AbortSignal))
    expect((await compare('?sessionId=owner&seq=9&index=1')).status).toBe(404)
    expect((await compare('?sessionId=owner&seq=8&index=0')).status).toBe(404)
    expect((await compare('?sessionId=other&seq=9&index=0')).status).toBe(404)
    for (const bad of ['', '?seq=9&index=0', '?sessionId=owner&seq=9', '?sessionId=owner&seq=9&index=-1', '?sessionId=owner&seq=x&index=0']) {
      expect((await compare(bad)).status).toBe(400)
    }
    diff.mockRejectedValueOnce(new Error('/private/objects'))
    const failed = await compare()
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('/private/objects')
  })

  it('validates served comparisons', () => {
    const text = { kind: 'text', path: 'a', display: 'a', before: true, after: false, coarse: true, hunks: [] }
    expect(isChangesDiff(text)).toBe(true)
    expect(isChangesDiff({ ...text, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines: ['-x', ' y', '+z'] }] })).toBe(true)
    expect(isChangesDiff({ kind: 'binary', path: 'a', display: 'a' })).toBe(true)
    expect(isChangesDiff({ kind: 'oversized', path: 'a', display: 'a' })).toBe(true)
    expect(isChangesDiff({ kind: 'other', path: 'a', display: 'a' })).toBe(false)
    expect(isChangesDiff({ kind: 'binary', path: '', display: 'a' })).toBe(false)
    expect(isChangesDiff({ ...text, before: 'yes' })).toBe(false)
    expect(isChangesDiff({ ...text, hunks: [{ oldStart: -1, oldLines: 1, newStart: 1, newLines: 0, lines: [] }] })).toBe(false)
    expect(isChangesDiff({ ...text, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines: ['x'] }] })).toBe(false)
    expect(isChangesDiff({ ...text, hunks: [null] })).toBe(false)
    expect(isChangesDiff(null)).toBe(false)
  })
})

describe('pending changes routes', () => {
  it('serves the accumulated list and its comparisons, and acknowledges the Session', async () => {
    const { readPending, comparePending, acknowledgePending, pendingData, comparison, acknowledge } = await fixture()
    expect(pendingChangesUrl(brandString<SessionId>('owner'))).toBe('api/changes.pending?sessionId=owner')
    expect(pendingDiffUrl(brandString<SessionId>('owner'), 0)).toBe('api/changes.pending.diff?sessionId=owner&index=0')
    expect(pendingAcknowledgeUrl(brandString<SessionId>('owner'))).toBe('api/changes.acknowledge?sessionId=owner')
    const listed = await readPending()
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual(pendingData)
    expect((await readPending('?sessionId=other')).status).toBe(404)
    expect((await readPending('')).status).toBe(400)
    const compared = await comparePending()
    expect(compared.status).toBe(200)
    expect(await compared.json()).toEqual(comparison)
    expect((await comparePending('?sessionId=owner&index=9')).status).toBe(404)
    expect((await comparePending('?sessionId=owner&index=x')).status).toBe(400)
    const acknowledged = await acknowledgePending()
    expect(acknowledged.status).toBe(200)
    expect(await acknowledged.json()).toEqual({ acknowledged: true })
    expect(acknowledge).toHaveBeenCalledWith('owner')
    expect(await (await acknowledgePending('?sessionId=other')).json()).toEqual({ acknowledged: false })
    expect((await acknowledgePending('')).status).toBe(400)
  })

  it('accepts named pending files and restores them through the pending routes', async () => {
    const { acceptFiles, restoreFiles, restoreOutcome, acceptPending, undoRestoreFiles, undoRestore } = await fixture()
    expect(pendingAcceptUrl(brandString<SessionId>('owner'), ['src/b.ts'])).toBe('api/changes.pending.accept?sessionId=owner&path=src%2Fb.ts')
    expect(pendingRestoreUrl(brandString<SessionId>('owner'), [0], true)).toBe('api/changes.pending.restore?sessionId=owner&index=0&force=1')
    const accepted = await acceptFiles()
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ accepted: 1 })
    expect(acceptPending).toHaveBeenCalledWith('owner', ['src/b.ts'])
    expect((await acceptFiles('?sessionId=owner')).status).toBe(200)
    expect((await acceptFiles('')).status).toBe(400)
    const restored = await restoreFiles()
    expect(restored.status).toBe(200)
    expect(await restored.json()).toEqual(restoreOutcome)
    expect((await restoreFiles('?sessionId=other&index=0')).status).toBe(404)
    expect((await restoreFiles('?sessionId=owner&index=x')).status).toBe(400)
    expect((await restoreFiles('')).status).toBe(400)
    // The undo route answers with the same restore-shaped outcome and calls the Host service once.
    expect(pendingUndoUrl(brandString<SessionId>('owner'))).toBe('api/changes.pending.undo?sessionId=owner')
    const undone = await undoRestoreFiles()
    expect(undone.status).toBe(200)
    expect(undone.headers.get('cache-control')).toBe('no-store')
    expect(await undone.json()).toEqual(restoreOutcome)
    expect(undoRestore).toHaveBeenLastCalledWith('owner', expect.any(AbortSignal))
    expect((await undoRestoreFiles('?sessionId=other')).status).toBe(404)
    expect((await undoRestoreFiles('')).status).toBe(400)
  })

  it('validates served pending lists and files', () => {
    expect(isPendingFile({ path: 'a', display: 'a', status: 'added' })).toBe(true)
    expect(isPendingFile({ path: 'a', display: 'a' })).toBe(false)
    expect(isPendingFile({ path: '', display: 'a' })).toBe(false)
    expect(isPendingChanges({ turns: [1], files: [] })).toBe(true)
    expect(isPendingChanges({ turns: [], files: [] })).toBe(false)
    expect(isPendingChanges({ turns: [0], files: [] })).toBe(false)
    expect(isPendingChanges({ turns: [1], files: [{ path: 'a' }] })).toBe(false)
    expect(isPendingRestoreOutcome({ restored: ['a'], kept: [], unsupported: [] })).toBe(true)
    expect(isPendingRestoreOutcome({ restored: ['a'], kept: 1, unsupported: [] })).toBe(false)
    // The undo field is read on its own, so a Host regression there cannot hide the list.
    expect(pendingUndoOf({ undo: { available: true, files: ['a'] } })).toEqual({ available: true, files: ['a'] })
    expect(pendingUndoOf({ undo: { available: false, files: ['a'] } })).toBeUndefined()
    expect(pendingUndoOf({ undo: { available: true, files: [1] } })).toBeUndefined()
    expect(pendingUndoOf({})).toBeUndefined()
    expect(pendingChangesOf({ turns: [1], files: [], undo: { available: true, files: ['a'] } }))
      .toEqual({ turns: [1], files: [], undo: { available: true, files: ['a'] } })
    expect(pendingChangesOf({ turns: [1], files: [], undo: { available: true } })).toEqual({ turns: [1], files: [] })
    expect(pendingChangesOf({ turns: [1], files: [{ path: 'a' }] })).toBeUndefined()
  })
})

describe('changed files native open route', () => {
  it('opens only verified paths inside the workspace', async () => {
    const { cwd, open, opener } = await fixture()
    expect(changedFileUrl(brandString<SessionId>('owner'), 9, 0)).toBe('api/changes.open?sessionId=owner&seq=9&index=0')
    const response = await open()
    expect(response.status).toBe(204)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(opener).toHaveBeenLastCalledWith({ path: await realpath(join(cwd, 'src', 'lib', 'a.ts')) }, expect.any(AbortSignal))
    expect((await open('?sessionId=owner&seq=9&index=2')).status).toBe(409)
    expect(opener).toHaveBeenCalledTimes(1)
  })

  it('requires a live idle owner in the recorded directory even when a browser has stale state', async () => {
    const { agent, getAgent, opener, open, desktop } = await fixture()
    getAgent.mockReturnValueOnce(undefined)
    expect((await open()).status).toBe(409)
    agent.status = 'running'
    expect((await open()).status).toBe(409)
    agent.status = 'idle'
    desktop.mockReturnValue({ name: 'server', available: false, fileManager: null })
    const check = '?sessionId=owner&seq=9&index=0&action=check'
    expect((await open(check)).status).toBe(204)
    agent.ctx.get = () => ({ get: () => '/other/workspace' })
    expect((await open(check)).status).toBe(409)
    expect(opener).not.toHaveBeenCalled()
  })

  it.each(['', '?seq=9', '?sessionId=owner', '?sessionId=owner&seq=9', '?sessionId=owner&seq=9&index=-1', '?sessionId=owner&seq=9&index=1.5', '?sessionId=owner&seq=x'])(
    'rejects invalid coordinates before reading: %s', async (query) => {
      const { open, readEvent } = await fixture()
      expect((await open(query)).status).toBe(400)
      expect(readEvent).not.toHaveBeenCalled()
    })

  it('refuses unrelated Sessions, forgotten summaries, unknown indices, and missing files', async () => {
    const { open, readEvent, opener, cwd } = await fixture()
    expect((await open('?sessionId=other&seq=9&index=0')).status).toBe(404)
    expect((await open('?sessionId=owner&seq=8&index=0')).status).toBe(404)
    expect((await open('?sessionId=owner&seq=9&index=5')).status).toBe(404)
    expect(readEvent).not.toHaveBeenCalled()
    await unlink(join(cwd, 'src', 'lib', 'a.ts'))
    expect((await open()).status).toBe(404)
    expect(opener).not.toHaveBeenCalled()
  })

  it('refuses opening without a desktop or a verified Host mapping and reports launcher failures', async () => {
    const { ctx, desktop, open, opener } = await fixture()
    desktop.mockReturnValueOnce({ name: 'desktop', available: false, fileManager: null })
    expect((await open()).status).toBe(409)
    const mapping = vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
    expect((await open()).status).toBe(422)
    mapping.mockRestore()
    opener.mockRejectedValueOnce(new Error('/private/host/path'))
    const failed = await open()
    expect(failed.status).toBe(500)
    expect(await failed.text()).not.toContain('/private/host/path')
    expect((await open()).status).toBe(204)
  })

  it('validates served summaries and logged announcements', () => {
    expect(isChangedFile({ path: 'a', display: 'a', added: 1, deleted: 2, binary: true })).toBe(true)
    expect(isChangedFile({ path: 'a', display: 'a', added: 1, deleted: 2, binary: false })).toBe(false)
    expect(isChangedFile({ path: 'a', display: 'a', added: 0, deleted: 0, oversized: true })).toBe(true)
    expect(isChangedFile({ path: 'a', display: 'a', added: 0, deleted: 0, oversized: 1 })).toBe(false)
    expect(isChangedFile({ path: '', display: 'a', added: 1, deleted: 2 })).toBe(false)
    expect(isChangedFile({ path: 'a', display: '', added: 1, deleted: 2 })).toBe(false)
    expect(isChangedFile({ path: 'a', display: 'a', added: 1.5, deleted: 2 })).toBe(false)
    expect(isChangedFile([])).toBe(false)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 0, added: 0, deleted: 0, files: [] })).toBe(true)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 1, added: 1, deleted: 0, files: [{ path: 'a', display: 'a', added: 1, deleted: 0 }] })).toBe(true)
    expect(isChangesSummary({ turn: '1', cwd: '/w', total: 0, added: 0, deleted: 0, files: [] })).toBe(false)
    expect(isChangesSummary({ turn: 0, cwd: '/w', total: 0, added: 0, deleted: 0, files: [] })).toBe(false)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 1.5, added: 0, deleted: 0, files: [] })).toBe(false)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 0, files: [] })).toBe(false)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 0, added: 0, deleted: 'x', files: [] })).toBe(false)
    expect(isChangesSummary({ turn: 1, cwd: '/w', total: 1, added: 1, deleted: 0, files: [{ path: 'a' }] })).toBe(false)
    expect(isChangesSummary({ turn: 1, total: 0, added: 0, deleted: 0, files: [] })).toBe(false)
    expect(isChangesSummary([])).toBe(false)
    expect(isChangesEvent({ turn: 1 })).toBe(true)
    expect(isChangesEvent({ turn: 1, extra: true })).toBe(true)
    expect(isChangesEvent({ turn: 0 })).toBe(false)
    expect(isChangesEvent({ turn: '1' })).toBe(false)
    expect(isChangesEvent(null)).toBe(false)
  })
})


it('queries handlers only after file authorization and forwards explicit application choices', async () => {
  const { browserPeer, handler, applications, opener, open, ctx } = await fixture()
  const url = 'http://localhost/api/changes.open?sessionId=owner&seq=9&index=0'
  const response = await handler.fetch(new Request(url), browserPeer)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual([{ id: 'player', name: 'Player', default: true, icon: null }])
  expect(opener).not.toHaveBeenCalled()
  expect((await open('?sessionId=owner&seq=9&index=0&application=player')).status).toBe(204)
  expect(opener.mock.lastCall?.[0]).toMatchObject({ application: 'player' })
  expect((await handler.fetch(new Request(url.replace('index=0', 'index=999')), browserPeer)).status).toBe(404)
  vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
  expect((await handler.fetch(new Request(url), browserPeer)).status).toBe(422)
  expect(applications).toHaveBeenCalledOnce()
})


it('rejects an unsupported changed-file action before invoking the desktop', async () => {
  const { open, opener } = await fixture()
  expect((await open('?sessionId=owner&seq=9&index=0&action=remove')).status).toBe(400)
  expect(opener).not.toHaveBeenCalled()
})
