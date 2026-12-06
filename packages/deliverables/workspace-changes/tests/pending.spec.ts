/** Accumulated review: the pending list merges every turn since the last acknowledgement into one list. */
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-fs'
import * as WorkspaceChanges from '../src/index.ts'
import { endTurn, git, scratchDir, settle, startTurn, toolCall } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

const signal = new AbortController().signal

async function boot() {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkspaceChanges, {} as WorkspaceChanges.Config)
  return ctx
}

async function repository(): Promise<string> {
  const cwd = await scratchDir('dsh-workspace-changes-pending-', cleanups)
  git(cwd, 'init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'a.txt'), 'l1\nl2\nl3\n')
  await writeFile(join(cwd, 'b.txt'), 'x\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  return cwd
}

/** Record one top-level turn whose change the given callback applies after the turn's baseline exists. */
async function record(ctx: Context, session: Session, turn: number, change: () => Promise<void>): Promise<void> {
  startTurn(session, turn)
  await settle(ctx, session)
  await change()
  toolCall(session, turn, 'bash', { command: 'change' })
  endTurn(session, turn)
  await settle(ctx, session)
}

/** Every line a comparison carries, with its `+`, `-`, or space prefix. */
function linesOf(diff: WorkspaceChanges.WorkspaceFileDiff | undefined): string[] {
  return diff?.kind === 'text' ? diff.hunks.flatMap(hunk => hunk.lines) : []
}

describe('workspace-changes accumulated review', { timeout: 30_000 }, () => {
  it('merges the turns since the last acknowledgement into one pending list', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('pending'), meta: { cwd } })

    await record(ctx, session, 1, () => writeFile(join(cwd, 'a.txt'), 'l1\nl2 model\nl3\n'))
    await record(ctx, session, 2, async () => {
      await writeFile(join(cwd, 'b.txt'), 'x model\n')
      await rm(join(cwd, 'a.txt'))
    })

    const pending = ctx.workspaceChanges.pending(session.id)

    expect(pending).toEqual({
      turns: [1, 2],
      files: [
        { path: 'a.txt', display: 'a.txt', status: 'deleted' },
        { path: 'b.txt', display: 'b.txt', status: 'modified' },
      ],
    })
    // A file deleted by the later turn still has its earliest turn-start content as the baseline.
    const deleted = await ctx.workspaceChanges.pendingDiff(session.id, 0, signal)
    expect(deleted).toMatchObject({ kind: 'text', path: 'a.txt', before: true, after: false })
    expect(linesOf(deleted).filter(line => line.startsWith('-'))).toEqual(['-l1', '-l2', '-l3'])
  })

  it('compares one path from its earliest un-acknowledged baseline to its latest content', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('baseline'), meta: { cwd } })

    await record(ctx, session, 1, () => writeFile(join(cwd, 'a.txt'), 'T1\nl2\nl3\n'))
    await record(ctx, session, 2, () => writeFile(join(cwd, 'a.txt'), 'T2\nl2\nl3\n'))

    const pending = ctx.workspaceChanges.pending(session.id)
    expect(pending).toEqual({ turns: [1, 2], files: [{ path: 'a.txt', display: 'a.txt', status: 'modified' }] })
    const joined = linesOf(await ctx.workspaceChanges.pendingDiff(session.id, 0, signal)).join('\n')
    expect(joined).toContain('-l1')
    expect(joined).toContain('+T2')
    expect(joined).not.toContain('T1')
  })

  it('drops a file the window created and removed, and reports a rename as moved', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('net'), meta: { cwd } })

    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'temp.txt'), 'gone soon\n')
      git(cwd, 'mv', 'b.txt', 'c.txt')
    })
    await record(ctx, session, 2, () => rm(join(cwd, 'temp.txt')))

    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1, 2],
      files: [{ path: 'c.txt', display: 'c.txt', status: 'moved' }],
    })
  })

  it('accepts one path at a time and lists it again only after a later turn changes it', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('accept'), meta: { cwd } })
    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'a.txt'), 'one\n')
      await writeFile(join(cwd, 'b.txt'), 'x one\n')
    })

    expect(ctx.workspaceChanges.acceptPending(session.id, ['b.txt'])).toBe(1)
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({ turns: [1], files: [{ path: 'a.txt', display: 'a.txt', status: 'modified' }] })

    await record(ctx, session, 2, () => writeFile(join(cwd, 'b.txt'), 'x two\n'))

    // The accepted change stays accepted, so the baseline is the turn that changed it afterwards.
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1, 2],
      files: [{ path: 'a.txt', display: 'a.txt', status: 'modified' }, { path: 'b.txt', display: 'b.txt', status: 'modified' }],
    })
    expect(ctx.workspaceChanges.acceptPending(brandString<SessionId>('other'))).toBe(0)
  })

  it('restores one pending file and drops it from the list', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('restore-pending'), meta: { cwd } })
    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'a.txt'), 'one\n')
      await writeFile(join(cwd, 'b.txt'), 'x one\n')
    })

    const outcome = await ctx.workspaceChanges.restorePending(session.id, [1], {}, signal)

    expect(outcome).toEqual({ restored: ['b.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x\n')
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('one\n')
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1],
      files: [{ path: 'a.txt', display: 'a.txt', status: 'modified' }],
      undo: { available: true, files: ['b.txt'] },
    })
    expect(await ctx.workspaceChanges.restorePending(session.id, undefined, {}, signal))
      .toEqual({ restored: ['a.txt'], kept: [], unsupported: [] })
    // The list is empty, but the restore it consumed is still undoable.
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1],
      files: [],
      undo: { available: true, files: ['a.txt'] },
    })
  })

  it('restores a rename chain to the first path of the window', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('chain'), meta: { cwd } })

    await record(ctx, session, 1, async () => { git(cwd, 'mv', 'b.txt', 'c.txt') })
    await record(ctx, session, 2, async () => { git(cwd, 'mv', 'c.txt', 'd.txt') })

    // The two records are one lineage: the earliest baseline, and the path that holds it now.
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1, 2],
      files: [{ path: 'd.txt', display: 'd.txt', status: 'moved' }],
    })

    expect(await ctx.workspaceChanges.restorePending(session.id, undefined, {}, signal))
      .toEqual({ restored: ['d.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x\n')
    await expect(readFile(join(cwd, 'c.txt'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(cwd, 'd.txt'), 'utf8')).rejects.toThrow()
  })

  it('keeps a rename whose old path holds the content of a later turn', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('recreated'), meta: { cwd } })

    await record(ctx, session, 1, async () => { git(cwd, 'mv', 'b.txt', 'c.txt') })
    await record(ctx, session, 2, () => writeFile(join(cwd, 'b.txt'), 'fresh\n'))

    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1, 2],
      files: [
        { path: 'b.txt', display: 'b.txt', status: 'added' },
        { path: 'c.txt', display: 'c.txt', status: 'moved' },
      ],
    })

    // Putting the baseline back at b.txt would overwrite the file the later turn created there.
    expect(await ctx.workspaceChanges.restorePending(session.id, [1], {}, signal))
      .toEqual({ restored: [], kept: ['c.txt'], unsupported: [] })
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('fresh\n')
    expect(await readFile(join(cwd, 'c.txt'), 'utf8')).toBe('x\n')
  })

  it('starts over after acknowledgement', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('ack'), meta: { cwd } })
    await record(ctx, session, 1, () => writeFile(join(cwd, 'a.txt'), 'one\nl2\nl3\n'))

    expect(ctx.workspaceChanges.acknowledge(session.id)).toBe(true)
    expect(ctx.workspaceChanges.pending(session.id)).toBeUndefined()
    expect(ctx.workspaceChanges.acknowledge(session.id)).toBe(false)

    await record(ctx, session, 2, () => writeFile(join(cwd, 'b.txt'), 'x two\n'))

    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [2],
      files: [{ path: 'b.txt', display: 'b.txt', status: 'modified' }],
    })
    expect(await ctx.workspaceChanges.pendingDiff(session.id, 1, signal)).toBeUndefined()
    expect(ctx.workspaceChanges.pending(brandString<SessionId>('elsewhere'))).toBeUndefined()
    expect(ctx.workspaceChanges.acknowledge(brandString<SessionId>('elsewhere'))).toBe(false)
  })
})
