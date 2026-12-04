/**
 * Judging the host this code is running in.
 *
 * A switch restarts the process that would report its own result, so the process
 * that comes up has to answer the same questions an outside verifier would: is
 * the loopback listener refusing unauthenticated requests, does the page load
 * every client bundle it preloads, and does a real image upload round-trip. It
 * answers them over the loopback listener with the launch token its launcher
 * wrote, because a probe that asked internal services instead would pass on a
 * host whose web entry is broken.
 *
 * @module @deepseek-ai/dsh-release-switcher/self-probe
 */

import type { HealthGateObservation } from '@deepseek-ai/dsh-release-ledger'
import { TINY_PNG, cookieOf, type ProbeFetch } from './probe.ts'

/** Matches one preload combo URL the page asks the browser to fetch. */
const COMBO_URL = /"((?:plugins\/\?\?)[^"]+)"/gu

/** Everything the self-probe needs from the running host. */
export interface SelfProbeOptions {
  /** Loopback origin, such as `http://127.0.0.1:3085`. */
  readonly origin: string
  /** This process's launch token, or `null` when the launcher exposes none. */
  readonly launchToken: string | null
  /** Session the upload check writes into, or `null` when none is configured. */
  readonly sessionId: string | null
  /** Version this build reports. */
  readonly version: string
  /** Path this process was launched from. */
  readonly processPath: string
  /** Whether every required plugin settled, read from the loader rather than over HTTP. */
  readonly requiredPluginsActive: boolean
  /** HTTP client, injected so a test never opens a socket. */
  readonly fetch: ProbeFetch
  /** Image to upload; defaults to a 2x2 PNG. */
  readonly png?: Uint8Array
}

/**
 * Build the observation of the running host.
 *
 * Every step fails to its own criterion rather than throwing: a probe that
 * rejects cannot distinguish "this build cannot upload" from "the probe itself
 * broke", and the second one must not roll a device back.
 * @param options - origin, launch token, upload session, and the injected client.
 * @returns a function that observes the running host once.
 */
export function createSelfProbe(options: SelfProbeOptions): () => Promise<HealthGateObservation> {
  const base = options.origin.endsWith('/') ? options.origin.slice(0, -1) : options.origin
  const png = options.png ?? TINY_PNG

  /**
   * Exchange the launch token for a browser cookie.
   * @returns the cookie, or `null` when the exchange did not hand one out.
   */
  async function signIn(): Promise<string | null> {
    if (options.launchToken === null) return null
    const response = await options.fetch(`${base}/?token=${encodeURIComponent(options.launchToken)}`, { redirect: 'manual' })
    if (response.status !== 303 && response.status !== 200) return null
    return cookieOf(response.header('set-cookie'))
  }

  /**
   * Fetch the page and every client bundle it preloads.
   * @param cookie - signed-in browser cookie.
   * @returns whether the page rendered and every combo answered 200.
   */
  async function bundlesLoad(cookie: string): Promise<boolean> {
    const page = await options.fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' })
    if (page.status !== 200) return false
    const urls = [...(await page.text()).matchAll(COMBO_URL)].map(match => match[1] as string)
    if (urls.length === 0) return false
    for (const url of urls) {
      const asset = await options.fetch(`${base}/${url}`, { headers: { cookie }, redirect: 'manual' })
      if (asset.status !== 200) return false
    }
    return true
  }

  /**
   * Upload one image into the configured probe session.
   * @param cookie - signed-in browser cookie.
   * @returns whether the host stored it and reported back its dimensions.
   */
  async function uploadOnce(cookie: string): Promise<boolean> {
    if (options.sessionId === null) return false
    const url = `${base}/api/session/uploadFileBinary?sessionId=${encodeURIComponent(options.sessionId)}&mediaType=image/png`
    const response = await options.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', cookie },
      body: png,
      redirect: 'manual',
    })
    if (response.status !== 200) return false
    try {
      const result = JSON.parse(await response.text()) as { ok?: unknown; width?: unknown; height?: unknown }
      return result.ok === true
        && typeof result.width === 'number' && result.width > 0
        && typeof result.height === 'number' && result.height > 0
    } catch {
      return false
    }
  }

  return async function selfProbe(): Promise<HealthGateObservation> {
    const observation = (fields: Pick<HealthGateObservation, 'localPort401' | 'imageUploadOk' | 'clientBundlesOk'>): HealthGateObservation => ({
      version: options.version,
      processPath: options.processPath,
      requiredPluginsActive: options.requiredPluginsActive,
      ...fields,
    })
    let localPort401 = false
    try {
      const unauthenticated = await options.fetch(`${base}/`, { redirect: 'manual' })
      localPort401 = unauthenticated.status === 401
    } catch {
      return observation({ localPort401: false, imageUploadOk: false, clientBundlesOk: false })
    }
    if (!localPort401) return observation({ localPort401, imageUploadOk: false, clientBundlesOk: false })
    let cookie: string | null
    try {
      cookie = await signIn()
    } catch {
      cookie = null
    }
    if (cookie === null) return observation({ localPort401, imageUploadOk: false, clientBundlesOk: false })
    const [imageUploadOk, clientBundlesOk] = await Promise.all([
      uploadOnce(cookie).catch(() => false),
      bundlesLoad(cookie).catch(() => false),
    ])
    return observation({ localPort401, imageUploadOk, clientBundlesOk })
  }
}
