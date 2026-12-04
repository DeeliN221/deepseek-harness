import { describe, expect, it } from 'vitest'
import type { SwitchTarget } from '@deepseek-ai/dsh-release-ledger'
import { createProbe, type ProbeFetch, type ProbeResponse } from '../src/probe.ts'

/** Base URL the probe is pointed at. */
const BASE = 'http://127.0.0.1:3080'

/** Launch token the host printed. */
const TOKEN = 'launch-token-value'

/** The set being observed. */
const TARGET: SwitchTarget = { id: '0.2.18-28c0ecb3-aaaaaaaa', setRoot: '/sets/s2' }

/** A page that preloads one combo. */
const PAGE = '<script>"plugins/??@deepseek-ai/dsh-client-ui-chat/client.js&rev=abc123"</script>'

/**
 * Build a response with the fields the probe reads.
 * @param status - HTTP status.
 * @param options - headers, and the body as text or already-encoded JSON.
 * @returns the response.
 */
function respond(status: number, options: { cookie?: string; body?: string } = {}): ProbeResponse {
  return {
    status,
    header: name => (name.toLowerCase() === 'set-cookie' ? (options.cookie ?? null) : null),
    text: async () => options.body ?? '',
  }
}

/** Routes a fake host answers on, each individually breakable. */
interface Script {
  readonly unauthStatus?: number
  readonly cookie?: string | null
  readonly uploadBody?: string
  readonly uploadStatus?: number
  readonly pageStatus?: number
  readonly comboStatus?: number
}

/**
 * Build a fetch that scripts one host's answers and records every URL asked.
 * @param script - which answers to vary.
 * @returns the fetch and its call log.
 */
function fetchOf(script: Script = {}): { fetch: ProbeFetch; calls: string[] } {
  const calls: string[] = []
  const fetch: ProbeFetch = async (url, init) => {
    calls.push(url)
    if (url === `${BASE}/` && init?.headers?.cookie !== undefined) {
      return respond(script.pageStatus ?? 200, { body: PAGE })
    }
    if (url === `${BASE}/`) {
      return respond(script.unauthStatus ?? 401)
    }
    if (url.startsWith(`${BASE}/?token=`)) {
      const cookie = script.cookie === undefined ? 'dsh-auth-abc=payload' : script.cookie
      return cookie === null ? respond(401) : respond(303, { cookie })
    }
    if (url.includes('/api/session/uploadFileBinary')) {
      return respond(script.uploadStatus ?? 200, {
        body: script.uploadBody ?? JSON.stringify({ ok: true, width: 2, height: 2 }),
      })
    }
    if (url.includes('plugins/??')) {
      return respond(script.comboStatus ?? 200, { body: '/* bundle */' })
    }
    return respond(404)
  }
  return { fetch, calls }
}

/** A probe bound to a scripted host. */
function probeOf(script: Script = {}): { probe: ReturnType<typeof createProbe>; calls: string[] } {
  const { fetch, calls } = fetchOf(script)
  const probe = createProbe({
    baseUrl: BASE,
    token: TOKEN,
    fetch,
    sessionId: async () => 'session-probe',
    requiredPluginsActive: () => true,
    versionOf: async () => '0.2.18',
    processPath: async () => '/sets/s2/dsh-launch',
  })
  return { probe, calls }
}

describe('createProbe', () => {
  it('reports a usable host when every check holds', async () => {
    const observation = await probeOf().probe(TARGET)
    expect(observation).toEqual({
      version: '0.2.18',
      localPort401: true,
      processPath: '/sets/s2/dsh-launch',
      requiredPluginsActive: true,
      imageUploadOk: true,
      clientBundlesOk: true,
    })
  })

  it('proves the token exchange and the upload happen on the same surface a browser uses', async () => {
    const { probe, calls } = probeOf()
    await probe(TARGET)
    expect(calls).toContain(`${BASE}/?token=${TOKEN}`)
    expect(calls.some(url => url.includes('sessionId=session-probe'))).toBe(true)
    expect(calls.some(url => url.includes('plugins/??'))).toBe(true)
  })

  it('stops after the loopback check when the host is not refusing anonymous requests', async () => {
    const { probe, calls } = probeOf({ unauthStatus: 200 })
    const observation = await probe(TARGET)
    expect(observation.localPort401).toBe(false)
    expect(observation.imageUploadOk).toBe(false)
    expect(observation.clientBundlesOk).toBe(false)
    expect(calls.some(url => url.includes('/api/session/uploadFileBinary'))).toBe(false)
  })

  it('treats a refused token exchange as an unusable host', async () => {
    const { probe, calls } = probeOf({ cookie: null })
    const observation = await probe(TARGET)
    expect(observation.imageUploadOk).toBe(false)
    expect(calls.some(url => url.includes('/api/session/uploadFileBinary'))).toBe(false)
  })

  it('does not accept an upload that stored nothing without dimensions', async () => {
    const { probe } = probeOf({ uploadBody: JSON.stringify({ ok: true }) })
    expect((await probe(TARGET)).imageUploadOk).toBe(false)
  })

  it('does not accept an upload the host rejected', async () => {
    const { probe } = probeOf({ uploadBody: JSON.stringify({ ok: false, error: { code: 'gateway/internal' } }) })
    expect((await probe(TARGET)).imageUploadOk).toBe(false)
  })

  it('does not accept a non-JSON upload response', async () => {
    const { probe } = probeOf({ uploadStatus: 500, uploadBody: '<html>502</html>' })
    expect((await probe(TARGET)).imageUploadOk).toBe(false)
  })

  it('fails the bundle check when one combo does not answer 200', async () => {
    const { probe } = probeOf({ comboStatus: 404 })
    const observation = await probe(TARGET)
    expect(observation.clientBundlesOk).toBe(false)
    expect(observation.imageUploadOk).toBe(true)
  })

  it('fails the bundle check when the page itself does not render', async () => {
    const { probe } = probeOf({ pageStatus: 500 })
    expect((await probe(TARGET)).clientBundlesOk).toBe(false)
  })

  it('fails the bundle check when the page preloads nothing', async () => {
    const { fetch } = fetchOf()
    const probe = createProbe({
      baseUrl: BASE,
      token: TOKEN,
      fetch: async (url, init) => (url === `${BASE}/` && init?.headers?.cookie !== undefined ? respond(200, { body: '<html></html>' }) : fetch(url, init)),
      sessionId: async () => 'session-probe',
      requiredPluginsActive: () => true,
      versionOf: async () => '0.2.18',
      processPath: async () => '/sets/s2/dsh-launch',
    })
    expect((await probe(TARGET)).clientBundlesOk).toBe(false)
  })

  it('reads the plugin state from the loader rather than over HTTP', async () => {
    const { fetch } = fetchOf()
    const probe = createProbe({
      baseUrl: BASE,
      token: TOKEN,
      fetch,
      sessionId: async () => 'session-probe',
      requiredPluginsActive: () => false,
      versionOf: async () => '0.2.18',
      processPath: async () => '/sets/s2/dsh-launch',
    })
    expect((await probe(TARGET)).requiredPluginsActive).toBe(false)
  })
})
