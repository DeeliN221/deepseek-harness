/** Saved comparisons are local to one owned change and fail independently. */
import { createHash } from 'node:crypto'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { readHistory, saveHistory } from '../src/history.ts'
import { scratchDir } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const id = brandString<SessionId>('history')
const signal = new AbortController().signal
const files = ['first', 'second'].map(path => ({ path, display: path, added: 1, deleted: 1 }))
const summary = { turn: 1, cwd: '/project', files, total: 2, added: 2, deleted: 2 }
const event = { seq: 3, time: 1234, data: { turn: 1, summary } }
const comparison = (path: string) => ({
  kind: 'text' as const, path, display: path, before: true, after: true, coarse: false,
  hunks: [{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, lines: ['-before', '+after'] }],
})
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

it('isolates missing, corrupt and misaddressed files from other comparisons', async () => {
  const root = await scratchDir('dsh-changes-', cleanups)
  const refs = await Promise.all(files.map(({ path }, index) => saveHistory(root, id, summary, index, comparison(path), signal)))
  const read = (ref: string, index = 0) => readHistory(root, id, {
    ...event, data: { ...event.data, previews: [ref, refs[1]!] },
  }, index, signal)
  const other = brandString<SessionId>('another')
  const same = await saveHistory(root, other, { ...summary, cwd: '/other' }, 0, comparison('first'), signal)
  expect(same).toBe(refs[0])
  const crossSession = await readHistory(root, other, { ...event, data: { ...event.data, previews: refs } }, 0, signal)
  expect(crossSession).toMatchObject({ reason: 'invalid' })
  expect(await read(refs[1]!)).toMatchObject({ reason: 'invalid' })
  expect(await read('../escape')).toMatchObject({ reason: 'invalid' })
  expect(await read('a'.repeat(64))).toMatchObject({ reason: 'missing' })
  expect(await read(refs[0]!, 2)).toMatchObject({ reason: 'index' })
  await writeFile(join(root, hash(id), `${refs[0]}.zst`), 'corrupt')
  expect(await read(refs[0]!)).toMatchObject({ reason: 'invalid' })
  expect(await read(refs[0]!, 1)).toEqual(comparison('second'))
  for (const reason of ['not-saved', 'save-denied', 'disk-full']) expect(await read(reason)).toEqual({ kind: 'unavailable', reason })
  await expect(readHistory(root, id, event, 0, AbortSignal.abort())).rejects.toThrow()
})

it('labels a Git reconstruction only for the exact original announcement', async () => {
  const root = await scratchDir('dsh-changes-', cleanups)
  expect(await readHistory(root, id, event, 0, signal)).toMatchObject({ reason: 'summary-only' })
  const directory = join(root, hash(id))
  await mkdir(directory)
  const key = hash(JSON.stringify([id, 1, '/project', 0, 'first', 'first', 1, 1]))
  const expected = hash(JSON.stringify([key, 3, 1234, summary]))
  const target = join(directory, `recovered-${expected}.zst`)
  const diff = comparison('first')
  const bytes = zstdCompressSync(JSON.stringify({ key: expected, diff }))
  await writeFile(target, Buffer.concat([Buffer.from(hash(bytes)), bytes]))
  expect(await readHistory(root, id, event, 0, signal)).toEqual({ ...diff, recovered: true })
  expect(await readHistory(root, id, { ...event, seq: 4 }, 0, signal)).toMatchObject({ reason: 'summary-only' })
  await writeFile(target, bytes)
  expect(await readHistory(root, id, event, 0, signal)).toMatchObject({ reason: 'invalid' })
})

it.skipIf(process.platform === 'win32')('refuses a linked history directory for both reads and writes', async () => {
  const root = await scratchDir('dsh-changes-', cleanups)
  const link = join(root, 'alias')
  await symlink(root, link)
  await expect(saveHistory(link, id, summary, 0, comparison('first'), signal)).rejects.toThrow()
  expect(await readHistory(link, id, event, 0, signal)).toMatchObject({ reason: 'invalid' })
})
