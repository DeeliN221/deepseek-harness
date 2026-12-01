import { describe, expect, it } from 'vitest'
import { RELEASE_SWITCH_PATH, handleSwitchHttp, type SwitchSource } from '../src/http-route.ts'

/**
 * Build a source that records what it was asked to queue.
 * @param refuse - whether queueing throws.
 * @returns the source and the target ids it received.
 */
function sourceOf(refuse = false): { source: SwitchSource; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    source: {
      queueSwitch: async (targetSetId) => {
        asked.push(targetSetId)
        if (refuse) throw new Error('target set is not on this device')
        return { id: targetSetId, phase: 'judge' }
      },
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
  it('records the intent and answers 202 without restarting anything', async () => {
    const { source, asked } = sourceOf()
    const response = await handleSwitchHttp(source, post(JSON.stringify({ targetSetId: 'S2' })))
    expect(response.status).toBe(202)
    expect(asked).toEqual(['S2'])
    expect(await response.json()).toEqual({ ok: true, intent: { id: 'S2', phase: 'judge' } })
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
