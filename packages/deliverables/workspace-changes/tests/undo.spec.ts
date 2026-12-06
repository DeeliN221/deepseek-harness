/** Undoing a restore puts back what the restore overwrote, keeps a file edited after it, and consumes the batch. */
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
  const cwd = await scratchDir('dsh-workspace-changes-undo-', cleanups)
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

describe('workspace-changes undo', { timeout: 30_000 }, () => {
  it('puts back what restoring three files overwrote and consumes the batch', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('undo-three'), meta: { cwd } })
    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'a.txt'), 'l1\nl2 model\nl3\n')
      await writeFile(join(cwd, 'new.txt'), 'n1\n')
      await rm(join(cwd, 'b.txt'))
    })

    expect(await ctx.workspaceChanges.undoRestore(session.id, signal)).toBeUndefined()
    expect(await ctx.workspaceChanges.restorePending(session.id, undefined, {}, signal))
      .toEqual({ restored: ['a.txt', 'b.txt', 'new.txt'], kept: [], unsupported: [] })
    // Restoring every file empties the list while the payload still carries the undo.
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1],
      files: [],
      undo: { available: true, files: ['a.txt', 'b.txt', 'new.txt'] },
    })

    expect(await ctx.workspaceChanges.undoRestore(session.id, signal))
      .toEqual({ restored: ['a.txt', 'b.txt', 'new.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('l1\nl2 model\nl3\n')
    expect(await readFile(join(cwd, 'new.txt'), 'utf8')).toBe('n1\n')
    await expect(readFile(join(cwd, 'b.txt'), 'utf8')).rejects.toThrow()

    // The undone change is pending again, and the consumed batch leaves no undo field.
    const pending = ctx.workspaceChanges.pending(session.id)
    expect(pending?.files.map(file => file.display)).toEqual(['a.txt', 'b.txt', 'new.txt'])
    expect(pending?.undo).toBeUndefined()
    expect(await ctx.workspaceChanges.undoRestore(session.id, signal)).toBeUndefined()
    expect(await ctx.workspaceChanges.undoRestore(brandString<SessionId>('elsewhere'), signal)).toBeUndefined()
  })

  it('serves the empty pending list while its restore is undoable and drops it once undone', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('undo-empty'), meta: { cwd } })
    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'a.txt'), 'l1\nl2 model\nl3\n')
      await rm(join(cwd, 'b.txt'))
    })

    expect(await ctx.workspaceChanges.restorePending(session.id, undefined, {}, signal))
      .toEqual({ restored: ['a.txt', 'b.txt'], kept: [], unsupported: [] })
    // No file is left to review, but the payload keeps naming the undo that would put them back.
    expect(ctx.workspaceChanges.pending(session.id)).toEqual({
      turns: [1],
      files: [],
      undo: { available: true, files: ['a.txt', 'b.txt'] },
    })

    expect(await ctx.workspaceChanges.undoRestore(session.id, signal))
      .toEqual({ restored: ['a.txt', 'b.txt'], kept: [], unsupported: [] })
    // The undo puts the review back, so the empty payload with its undo is gone.
    const pending = ctx.workspaceChanges.pending(session.id)
    expect(pending?.undo).toBeUndefined()
    expect(pending?.files.map(file => file.display)).toEqual(['a.txt', 'b.txt'])
  })

  it('keeps a file edited after its restore and puts the pending payload back', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('undo-kept'), meta: { cwd } })
    await record(ctx, session, 1, async () => {
      await writeFile(join(cwd, 'a.txt'), 'l1\nl2 model\nl3\n')
      await writeFile(join(cwd, 'b.txt'), 'x model\n')
    })

    expect(await ctx.workspaceChanges.restorePending(session.id, [0], {}, signal))
      .toEqual({ restored: ['a.txt'], kept: [], unsupported: [] })
    // The payload names what an undo would put back while the untouched file is still pending.
    expect(ctx.workspaceChanges.pending(session.id)?.undo).toEqual({ available: true, files: ['a.txt'] })

    await writeFile(join(cwd, 'a.txt'), 'hand edit\n')

    expect(await ctx.workspaceChanges.undoRestore(session.id, signal))
      .toEqual({ restored: [], kept: ['a.txt'], unsupported: [] })
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('hand edit\n')
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x model\n')
    // The kept file stays restored, so only the file the restore never touched is still pending.
    expect(ctx.workspaceChanges.pending(session.id)?.files.map(file => file.display)).toEqual(['b.txt'])
    expect(ctx.workspaceChanges.pending(session.id)?.undo).toBeUndefined()
  })

  it('puts a renamed file back on both ends when its restore is undone', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('undo-rename'), meta: { cwd } })
    await record(ctx, session, 1, async () => { git(cwd, 'mv', 'b.txt', 'c.txt') })

    expect(await ctx.workspaceChanges.restorePending(session.id, undefined, {}, signal))
      .toEqual({ restored: ['c.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x\n')

    expect(await ctx.workspaceChanges.undoRestore(session.id, signal))
      .toEqual({ restored: ['c.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'c.txt'), 'utf8')).toBe('x\n')
    await expect(readFile(join(cwd, 'b.txt'), 'utf8')).rejects.toThrow()
  })
})
