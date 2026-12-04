import { describe, expect, it } from 'vitest'
import { RELEASE_STATUS_PATH, RELEASE_STATUS_ROUTE, handleStatusHttp, type ReleaseStatusView } from '../src/http-route.ts'

/** A status a device could report. */
const STATUS: ReleaseStatusView = {
  current: '0.2.18-28c0ecb3-19f606a8',
  previous: '0.2.17-4a57dd4b-19f606a8',
  sets: [
    { id: '0.2.17-4a57dd4b-19f606a8', version: '0.2.17', verifiedAt: '2026-11-30T10:00:00.000Z', current: false },
    { id: '0.2.18-28c0ecb3-19f606a8', version: '0.2.18', verifiedAt: '2026-12-01T10:00:00.000Z', current: true },
  ],
  rejected: [],
  corruptLedgerLines: [],
  switching: true,
  pending: { phase: 'judge', targetSetId: '0.2.18-28c0ecb3-19f606a8', requestedAt: '2026-12-01T10:00:00.000Z' },
  pendingError: null,
}

/**
 * Build the source the route reads.
 * @param fail - whether the source rejects.
 * @returns the source.
 */
function sourceOf(fail = false): { status: () => Promise<ReleaseStatusView> } {
  return {
    status: async () => {
      if (fail) throw new Error('ledger unreadable')
      return STATUS
    },
  }
}

describe('RELEASE_STATUS_ROUTE', () => {
  it('is the browser-relative form of the registered path', () => {
    expect(RELEASE_STATUS_PATH.startsWith('/api/')).toBe(true)
    expect(RELEASE_STATUS_ROUTE).toBe('api/release/status')
  })
})

describe('handleStatusHttp', () => {
  it('answers a GET with the position and forbids caching', async () => {
    const response = await handleStatusHttp(sourceOf(), new Request(`http://127.0.0.1:3080${RELEASE_STATUS_PATH}`))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual(STATUS)
  })

  it('refuses a method that would imply a state change', async () => {
    const response = await handleStatusHttp(sourceOf(), new Request(`http://127.0.0.1:3080${RELEASE_STATUS_PATH}`, { method: 'POST' }))
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET')
  })

  it('reports a broken ledger as an error instead of an empty position', async () => {
    const response = await handleStatusHttp(sourceOf(true), new Request(`http://127.0.0.1:3080${RELEASE_STATUS_PATH}`))
    expect(response.status).toBe(500)
    const body = await response.json() as { ok: boolean; error: { code: string; message: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('release/status-failed')
    expect(body.error.message).toBe('ledger unreadable')
  })
})
