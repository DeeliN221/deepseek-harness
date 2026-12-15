/** Restoring a recorded turn writes its turn-start content back, and a file edited after the turn is kept unless forced. */
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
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
import { endTurn, git, scratchDir, settle, shell, startTurn } from './support.ts'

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
  const cwd = await scratchDir('dsh-workspace-changes-restore-', cleanups)
  git(cwd, 'init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'a.txt'), 'l1\nl2\nl3\n')
  await writeFile(join(cwd, 'b.txt'), 'x\n')
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-q', '-m', 'init')
  return cwd
}

/** The sequence of the latest announcement for one session. */
function announcedSeq(session: Session): number {
  const event = session.snapshotEvents().filter(event => event.type === 'workspace/changes').at(-1)
  if (event === undefined) throw new Error('no workspace/changes announcement')
  return event.seq
}

/** Open a turn whose tool call changes three paths, and record the turn. */
async function recordedTurn(ctx: Context, cwd: string): Promise<{ session: Session; seq: number }> {
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('restore'), meta: { cwd } })
  startTurn(session, 1)
  await settle(ctx, session)
  await shell(ctx, session, 1, async () => {
    await writeFile(join(cwd, 'a.txt'), 'l1\nl2 model\nl3\n')
    await writeFile(join(cwd, 'new.txt'), 'n1\n')
    await rm(join(cwd, 'b.txt'))
  }, 'bash', { command: 'change three paths' })
  endTurn(session, 1)
  await settle(ctx, session)
  return { session, seq: announcedSeq(session) }
}

/** Open a turn whose tool call renames one tracked file, and record the turn. */
async function renamedTurn(ctx: Context, cwd: string, from: string, to: string): Promise<{ session: Session; seq: number }> {
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('rename'), meta: { cwd } })
  startTurn(session, 1)
  await settle(ctx, session)
  await shell(ctx, session, 1, () => { git(cwd, 'mv', from, to) }, 'bash', { command: 'rename' })
  endTurn(session, 1)
  await settle(ctx, session)
  return { session, seq: announcedSeq(session) }
}

describe('workspace-changes restore', { timeout: 30_000 }, () => {
  it('writes the turn-start content back and removes the files the turn created', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const { session, seq } = await recordedTurn(ctx, cwd)

    const result = await ctx.workspaceChanges.restore(session.id, seq, undefined, {}, signal)

    expect(result).toEqual({ restored: ['a.txt', 'b.txt', 'new.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('l1\nl2\nl3\n')
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x\n')
    await expect(readFile(join(cwd, 'new.txt'), 'utf8')).rejects.toThrow()
  })

  it('keeps a file edited after the turn and restores it only when forced', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const { session, seq } = await recordedTurn(ctx, cwd)
    await writeFile(join(cwd, 'a.txt'), 'hand edit\n')

    const kept = await ctx.workspaceChanges.restore(session.id, seq, undefined, {}, signal)

    expect(kept).toEqual({ restored: ['b.txt', 'new.txt'], kept: ['a.txt'], unsupported: [] })
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('hand edit\n')

    const forced = await ctx.workspaceChanges.restore(session.id, seq, [0], { force: true }, signal)

    expect(forced).toEqual({ restored: ['a.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('l1\nl2\nl3\n')
  })

  it('serves no restore for an unknown event and nothing for an unknown index', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const { session, seq } = await recordedTurn(ctx, cwd)

    expect(await ctx.workspaceChanges.restore(session.id, seq + 1, undefined, {}, signal)).toBeUndefined()
    expect(await ctx.workspaceChanges.restore(brandString<SessionId>('other'), seq, undefined, {}, signal)).toBeUndefined()
    expect(await ctx.workspaceChanges.restore(session.id, seq, [9], {}, signal))
      .toEqual({ restored: [], kept: [], unsupported: [] })
  })

  it('puts a renamed file back at its old path and removes the path the turn left', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const { session, seq } = await renamedTurn(ctx, cwd, 'b.txt', 'c.txt')

    const result = await ctx.workspaceChanges.restore(session.id, seq, undefined, {}, signal)

    expect(result).toEqual({ restored: ['c.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'b.txt'), 'utf8')).toBe('x\n')
    await expect(readFile(join(cwd, 'c.txt'), 'utf8')).rejects.toThrow()
  })

  it('puts the baseline back at the old path of a rename that also changed its content', async () => {
    const cwd = await repository()
    // git only pairs a byte-similar pair as a rename, so the fixture file holds enough lines for one edited line to stay similar.
    const lines = `${Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join('\n')}\n`
    await writeFile(join(cwd, 'big.txt'), lines)
    const ctx = await boot()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('rename-edit'), meta: { cwd } })
    startTurn(session, 1)
    await settle(ctx, session)
    await shell(ctx, session, 1, async () => {
      await rename(join(cwd, 'big.txt'), join(cwd, 'moved.txt'))
      await writeFile(join(cwd, 'moved.txt'), lines.replace('line 7\n', 'line 7 model\n'))
    }, 'bash', { command: 'rename and edit' })
    endTurn(session, 1)
    await settle(ctx, session)

    expect(await ctx.workspaceChanges.restore(session.id, announcedSeq(session), undefined, {}, signal))
      .toEqual({ restored: ['moved.txt'], kept: [], unsupported: [] })
    expect(await readFile(join(cwd, 'big.txt'), 'utf8')).toBe(lines)
    await expect(readFile(join(cwd, 'moved.txt'), 'utf8')).rejects.toThrow()
  })

  it('keeps a renamed file whose new path was edited after the turn', async () => {
    const cwd = await repository()
    const ctx = await boot()
    const { session, seq } = await renamedTurn(ctx, cwd, 'b.txt', 'c.txt')
    await writeFile(join(cwd, 'c.txt'), 'hand edit\n')

    expect(await ctx.workspaceChanges.restore(session.id, seq, undefined, {}, signal))
      .toEqual({ restored: [], kept: ['c.txt'], unsupported: [] })
    expect(await readFile(join(cwd, 'c.txt'), 'utf8')).toBe('hand edit\n')
    await expect(readFile(join(cwd, 'b.txt'), 'utf8')).rejects.toThrow()
  })
})
