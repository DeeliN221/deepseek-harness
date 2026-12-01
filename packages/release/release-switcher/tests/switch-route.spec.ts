import { describe, expect, it } from 'vitest'
import { RELEASE_SWITCH_PATH, SwitchRefusal, handleSwitchHttp, type SwitchSource } from '../src/http-route.ts'

/**
 * Build a source that records what it was asked to queue.
 * @param refuse - whether queueing throws.
 * @returns the source and the target ids it received.
 */
function sourceOf(refuse = false): { source: SwitchSource; asked: string[]; applied: () => number } {
  const asked: string[] = []
  let applied = 0
  return {
    asked,
    applied: () => applied,
    source: {
      queueSwitch: async (targetSetId) => {
        asked.push(targetSetId)
        if (refuse) throw new SwitchRefusal('target set is not on this device')
        return { id: targetSetId, phase: 'judge' }
      },
      applyQueued: () => { applied += 1 },
    },
  }
}

/**
 * Build a POST request.
 * @param body - raw body text.
 * @returns the request.
 */
function post(body: string): Request {
  return new Request(`http://127.0.0.1:3080${RELEASE_SWITCH_PATH}`, { method: 'POST', body })
}

describe('handleSwitchHttp', () => {
  it('records the intent, answers 202, and only then starts applying it', async () => {
    const { source, asked, applied } = sourceOf()
    const response = await handleSwitchHttp(source, post(JSON.stringify({ targetSetId: 'S2' })))
    expect(response.status).toBe(202)
    expect(asked).toEqual(['S2'])
    expect(applied()).toBe(1)
    expect(await response.json()).toEqual({ ok: true, intent: { id: 'S2', phase: 'judge' } })
  })

  it('does not start applying a switch it refused', async () => {
    const { source, applied } = sourceOf(true)
    const response = await handleSwitchHttp(source, post(JSON.stringify({ targetSetId: 'S9' })))
    expect(response.status).toBe(409)
    expect(applied()).toBe(0)
  })

  it('reports an internal failure as a server error, not as a refusal', async () => {
    const source: SwitchSource = {
      queueSwitch: async () => { throw new Error('ledger is unreadable') },
      applyQueued: () => {},
    }
    const response = await handleSwitchHttp(source, post(JSON.stringify({ targetSetId: 'S2' })))
    expect(response.status).toBe(500)
    const body = await response.json() as { error: { code: string; message: string } }
    expect(body.error.code).toBe('release/switch-failed')
    expect(body.error.message).toBe('ledger is unreadable')
  })

  it('refuses a GET, because reading is a different route', async () => {
    const response = await handleSwitchHttp(sourceOf().source, new Request(`http://127.0.0.1:3080${RELEASE_SWITCH_PATH}`))
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })

  it('refuses a body that is not JSON and one that names no set', async () => {
    const body = await handleSwitchHttp(sourceOf().source, post('{nope'))
    expect(body.status).toBe(400)
    const missing = await handleSwitchHttp(sourceOf().source, post(JSON.stringify({})))
    expect(missing.status).toBe(400)
    expect((await missing.json() as { error: { message: string } }).error.message).toBe('targetSetId is required')
  })

  it('reports a refused switch with the reason, so the panel can say why', async () => {
    const response = await handleSwitchHttp(sourceOf(true).source, post(JSON.stringify({ targetSetId: 'S9' })))
    expect(response.status).toBe(409)
    const body = await response.json() as { ok: boolean; error: { code: string; message: string } }
    expect(body.ok).toBe(false)
    expect(body.error.message).toBe('target set is not on this device')
  })
})
