import { describe, expect, it } from 'vitest'
import type { ProbeFetch, ProbeResponse } from '../src/probe.ts'
import { createSelfProbe, type SelfProbeOptions } from '../src/self-probe.ts'

/** Loopback origin the probe is pointed at. */
const ORIGIN = 'http://127.0.0.1:3085'

/** Launch token the launcher wrote. */
const TOKEN = 'launch-token-value'

/** A page that preloads one combo. */
const PAGE = '<script>"plugins/??@deepseek-ai/dsh-client-ui-chat/client.js&rev=abc123"</script>'

/**
 * Build a response with the fields the probe reads.
 * @param status - HTTP status.
 * @param options - headers and body text.
 * @returns the response.
 */
function responseOf(status: number, options: { headers?: Record<string, string>; body?: string } = {}): ProbeResponse {
  const headers = options.headers ?? {}
  return {
    status,
    header: name => headers[name.toLowerCase()] ?? null,
    text: async () => options.body ?? '',
  }
}

/**
 * Build a client that answers like a host that came up.
 * @param overrides - responses to use instead of the healthy ones, keyed by URL fragment.
 * @returns the client and the URLs it fetched, in order.
 */
function fetchOf(overrides: Record<string, ProbeResponse | 'throw'> = {}): { fetch: ProbeFetch; urls: string[] } {
  const urls: string[] = []
  const fetch: ProbeFetch = async (url, init) => {
    urls.push(`${init?.method ?? 'GET'} ${url}`)
    for (const [fragment, canned] of Object.entries(overrides)) {
      if (!url.includes(fragment)) continue
      if (canned === 'throw') throw new Error(`network refused ${fragment}`)
      return canned
    }
    if (url.endsWith('/?token=launch-token-value')) return responseOf(303, { headers: { 'set-cookie': 'dsh-auth-abc=value; path=/; httponly' } })
    if (url.endsWith('/api/session/uploadFileBinary?sessionId=probe-session&mediaType=image/png')) {
      return responseOf(200, { body: JSON.stringify({ ok: true, width: 2, height: 2 }) })
    }
    if (url.includes('/plugins/??')) return responseOf(200, { body: 'console.log(1)' })
    if (url === `${ORIGIN}/` && init?.headers !== undefined) return responseOf(200, { body: PAGE })
    if (url === `${ORIGIN}/`) return responseOf(401)
    return responseOf(404)
  }
  return { fetch, urls }
}

/**
 * Options for a host that came up on the target build.
 * @param fetch - injected client.
 * @returns the probe options.
 */
function optionsOf(fetch: ProbeFetch): SelfProbeOptions {
  return {
    origin: ORIGIN,
    launchToken: TOKEN,
    sessionId: 'probe-session',
    version: '0.2.18',
    processPath: '/sets/s2/dsh-launch',
    requiredPluginsActive: true,
    fetch,
  }
}

describe('createSelfProbe', () => {
  it('reports a host that serves its page, bundles, and a real upload', async () => {
    const { fetch } = fetchOf()
    const observation = await createSelfProbe(optionsOf(fetch))()
    expect(observation).toEqual({
      version: '0.2.18',
      processPath: '/sets/s2/dsh-launch',
      requiredPluginsActive: true,
      localPort401: true,
      imageUploadOk: true,
      clientBundlesOk: true,
    })
  })

  it('stops at the port criterion when the listener is not refusing anonymous requests', async () => {
    const { fetch, urls } = fetchOf({ [`${ORIGIN}/`]: responseOf(200, { body: PAGE }) })
    const observation = await createSelfProbe(optionsOf(fetch))()
    expect(observation.localPort401).toBe(false)
    expect(observation.imageUploadOk).toBe(false)
    expect(urls).toEqual([`GET ${ORIGIN}/`])
  })

  it('leaves the authenticated checks unmet when the launcher exposed no token', async () => {
    const { fetch } = fetchOf()
    const observation = await createSelfProbe({ ...optionsOf(fetch), launchToken: null })()
    expect(observation.localPort401).toBe(true)
    expect(observation.clientBundlesOk).toBe(false)
    expect(observation.imageUploadOk).toBe(false)
  })

  it('leaves the upload criterion unmet without a probe session', async () => {
    const { fetch } = fetchOf()
    const observation = await createSelfProbe({ ...optionsOf(fetch), sessionId: null })()
    expect(observation.clientBundlesOk).toBe(true)
    expect(observation.imageUploadOk).toBe(false)
  })

  it('records a failed upload rather than passing it', async () => {
    const { fetch } = fetchOf({
      'uploadFileBinary': responseOf(200, { body: JSON.stringify({ ok: true, width: 0, height: 0 }) }),
    })
    const observation = await createSelfProbe(optionsOf(fetch))()
    expect(observation.imageUploadOk).toBe(false)
    expect(observation.clientBundlesOk).toBe(true)
  })

  it('keeps a network failure inside the observation instead of rejecting', async () => {
    const { fetch } = fetchOf({ [`${ORIGIN}/`]: 'throw' })
    const observation = await createSelfProbe(optionsOf(fetch))()
    expect(observation.localPort401).toBe(false)
    expect(observation.imageUploadOk).toBe(false)
  })
})
