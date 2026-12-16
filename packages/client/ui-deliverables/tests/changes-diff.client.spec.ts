// @vitest-environment jsdom
/** The comparison store: served comparisons stay, failures retry, resets and disposal forget. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { changesDiffUrl, recordedAdditions, type ChangesDiff } from '../src/changes.ts'
import { ChangesDiffStore } from '../src/client/changes-diff.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

afterEach(() => { vi.unstubAllGlobals() })

const SESSION = brandString<SessionId>('viewed')
const URL_ = changesDiffUrl(SESSION, 5, 1)
const text: ChangesDiff = {
  kind: 'text', path: 'a.ts', display: 'a.ts', before: true, after: true, coarse: false,
  hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
}

describe('ChangesDiffStore', () => {
  it('retries each unavailable comparison, shares in-flight requests and keeps the recovered result for display only', async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    const store = new ChangesDiffStore()
    for (const reason of ['summary-only', 'not-saved', 'save-denied', 'disk-full', 'missing', 'invalid', 'denied', 'read-failed', 'session', 'event', 'index']) {
      const failure = { kind: 'unavailable', reason }
      const status = reason === 'denied' ? 403 : reason === 'session' ? 404 : 200
      fetcher.mockResolvedValueOnce(Response.json(failure, { status }))
      await store.load(SESSION, 5, 1)
      expect(store.state.getSnapshot()[URL_]).toEqual(failure)
    }
    const recovered = { ...text, recovered: true, previousPath: 'old.ts' } as const
    fetcher.mockClear().mockResolvedValueOnce(Response.json(recovered))
    await Promise.all([store.load(SESSION, 5, 1), store.load(SESSION, 5, 1)])
    await store.load(SESSION, 5, 1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(store.state.getSnapshot()[URL_]).toEqual(recovered)
    expect(recordedAdditions(recovered).size).toBe(0)
    await store.dispose()
  })

  it('rejects invalid comparisons and keeps HTTP errors separate from snapshot failures', async () => {
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    const store = new ChangesDiffStore()
    for (const [response, expected] of [
      [new Response('{'), 'malformed'],
      [Response.json({ kind: 'unavailable', reason: 'unknown' }), 'malformed'],
      [Response.json({ ...text, recovered: false }), 'malformed'],
      [Response.json({ ...text, previousPath: '' }), 'malformed'],
      [Response.json({ ...text, previousPath: 12 }), 'malformed'],
      [Response.json(text, { status: 400 }), 'request'],
      [new Response(null, { status: 401 }), 'denied'],
      [new Response(null, { status: 403 }), 'denied'],
      [Response.json({ kind: 'unavailable', reason: 'session' }, { status: 403 }), 'denied'],
      [Response.json(text, { status: 500 }), 'error'],
    ] as const) {
      fetcher.mockResolvedValueOnce(response)
      await store.load(SESSION, 5, 1)
      expect(store.state.getSnapshot()[URL_]).toBe(expected)
    }
    await store.dispose()
  })

  it('keeps served comparisons, retries failures, and forgets on reset and disposal', async () => {
    const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
    vi.stubGlobal('fetch', fetcher)
    const store = new ChangesDiffStore()
    fetcher.mockResolvedValueOnce(Response.json(text))
    await store.load(SESSION, 5, 1)
    expect(store.state.getSnapshot()[URL_]).toEqual(text)
    await store.load(SESSION, 5, 1)
    expect(fetcher).toHaveBeenCalledTimes(1)
    fetcher.mockResolvedValueOnce(new Response('gone', { status: 404 }))
    await store.load(SESSION, 5, 2)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 2)]).toBe('missing')
    fetcher.mockResolvedValueOnce(Response.json(text))
    await store.load(SESSION, 5, 2)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 2)]).toEqual(text)
    expect(fetcher).toHaveBeenCalledTimes(3)
    fetcher.mockResolvedValueOnce(new Response('boom', { status: 500 }))
    await store.load(SESSION, 5, 3)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 3)]).toBe('error')
    fetcher.mockResolvedValueOnce(Response.json({ kind: 'text' }))
    await store.load(SESSION, 5, 3)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 3)]).toBe('malformed')
    fetcher.mockRejectedValueOnce(new Error('offline'))
    await store.load(SESSION, 5, 3)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 3)]).toBe('network')
    fetcher.mockResolvedValueOnce(Response.json({ kind: 'oversized', path: 'p', display: 'p' }))
    await store.load(SESSION, 5, 3)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 5, 3)]).toEqual({ kind: 'oversized', path: 'p', display: 'p' })
    store.reset()
    expect(store.state.getSnapshot()).toEqual({})
    let settle!: (response: Response) => void
    fetcher.mockReturnValueOnce(new Promise<Response>((resolve) => { settle = resolve }))
    const stale = store.load(SESSION, 5, 1)
    expect(store.state.getSnapshot()[URL_]).toBe('loading')
    store.reset()
    settle(Response.json(text))
    await stale
    expect(store.state.getSnapshot()[URL_]).toBeUndefined()
    fetcher.mockReturnValueOnce(new Promise<Response>((resolve) => { settle = resolve }))
    const late = store.load(SESSION, 5, 1)
    const disposal = store.dispose()
    settle(Response.json(text))
    await Promise.all([late, disposal])
    expect(store.state.getSnapshot()[URL_]).toBe('loading')
    await store.load(SESSION, 6, 0)
    expect(store.state.getSnapshot()[changesDiffUrl(SESSION, 6, 0)]).toBeUndefined()
  })
})
