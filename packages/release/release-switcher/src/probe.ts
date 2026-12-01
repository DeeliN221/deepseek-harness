/** Observing a freshly restarted host through its own loopback listener. @module @deepseek-ai/dsh-release-switcher/probe */

import type { HealthGateObservation, SwitchTarget } from '@deepseek-ai/dsh-release-ledger'

/** The subset of a fetch response the probe reads. */
export interface ProbeResponse {
  /** HTTP status code. */
  readonly status: number
  /** Response headers, read by name. */
  header(name: string): string | null
  /** Whole response body as text. */
  text(): Promise<string>
}

/** One HTTP request; `redirect: 'manual'` keeps a 303 visible instead of following it. */
export type ProbeFetch = (
  url: string,
  init?: { readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: Uint8Array; readonly redirect?: 'manual' | 'follow' },
) => Promise<ProbeResponse>

/** Everything the probe needs from the host it runs on. */
export interface ProbeOptions {
  /** Loopback base URL, such as `http://127.0.0.1:3080`. */
  readonly baseUrl: string
  /** The process launch token `dsh web` printed at startup. */
  readonly token: string
  /** HTTP client, injected so a test never opens a socket. */
  readonly fetch: ProbeFetch
  /** Resolve a throwaway session id the upload probe may write into. */
  readonly sessionId: () => Promise<string>
  /** Whether every required plugin settled; read from the loader, not over HTTP. */
  readonly requiredPluginsActive: () => boolean
  /** Version the host process reports for a target. */
  readonly versionOf: (target: SwitchTarget) => Promise<string>
  /** Path the running process actually came from. */
  readonly processPath: () => Promise<string>
  /** Image to upload; defaults to a 2x2 PNG. */
  readonly png?: Uint8Array
}

/** A 2x2 PNG, small enough that a slow ring buffer cannot be blamed for a failure. */
export const TINY_PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAACCAYAAACZgbYnAAAAEklEQVR42mP8z8BQz0AEYBxVSFUFAG0lA/9b3l0WAAAAAElFTkSuQmCC', 'base64'))

/** Matches one preload combo URL the page asks the browser to fetch. */
const COMBO_URL = /"((?:plugins\/\?\?)[^"]+)"/gu

/**
 * Read the cookie a token exchange sets.
 * @param header - the response's `set-cookie` value.
 * @returns `name=value`, or `null` when the response set no cookie.
 */
export function cookieOf(header: string | null): string | null {
  if (header === null || header === '') return null
  const first = header.split(';')[0]?.trim() ?? ''
  return first === '' ? null : first
}

/**
 * Build the probe that fills a gate observation from a running host.
 *
 * The checks are deliberately made over the same surface a browser uses: the
 * loopback listener, the launch token, and the page's own preload list. A probe
 * that asked internal services instead would pass on a host whose web entry is
 * broken, which is the failure it exists to catch.
 * @param options - loopback base URL, launch token, and the injected HTTP client.
 * @returns a function that observes one target, ready for the switch transaction.
 */
export function createProbe(options: ProbeOptions): (target: SwitchTarget) => Promise<HealthGateObservation> {
  const base = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl
  const png = options.png ?? TINY_PNG

  /**
   * Exchange the launch token for a browser cookie.
   * @returns the cookie, or `null` when the exchange did not hand one out.
   */
  async function signIn(): Promise<string | null> {
    const response = await options.fetch(`${base}/?token=${encodeURIComponent(options.token)}`, { redirect: 'manual' })
    if (response.status !== 303 && response.status !== 200) return null
    return cookieOf(response.header('set-cookie'))
  }

  /**
   * Upload one image into a throwaway session.
   * @param cookie - signed-in browser cookie.
   * @returns whether the host stored it and reported back its dimensions.
   */
  async function uploadOnce(cookie: string): Promise<boolean> {
    const sessionId = await options.sessionId()
    const url = `${base}/api/session/uploadFileBinary?sessionId=${encodeURIComponent(sessionId)}&mediaType=image/png`
    const response = await options.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', cookie },
      body: png,
      redirect: 'manual',
    })
    if (response.status !== 200) return false
    let parsed: unknown
    try {
      parsed = JSON.parse(await response.text())
    } catch {
      return false
    }
    const result = parsed as { ok?: unknown; width?: unknown; height?: unknown }
    return result.ok === true
      && typeof result.width === 'number' && result.width > 0
      && typeof result.height === 'number' && result.height > 0
  }

  /**
   * Fetch every client bundle the page preloads.
   * @param cookie - signed-in browser cookie.
   * @returns whether the page rendered and every combo answered 200.
   */
  async function bundlesLoad(cookie: string): Promise<boolean> {
    const page = await options.fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' })
    if (page.status !== 200) return false
    const html = await page.text()
    const urls = [...html.matchAll(COMBO_URL)].map(match => match[1] as string)
    if (urls.length === 0) return false
    for (const url of urls) {
      const asset = await options.fetch(`${base}/${url}`, { headers: { cookie }, redirect: 'manual' })
      if (asset.status !== 200) return false
    }
    return true
  }

  return async function probe(target: SwitchTarget): Promise<HealthGateObservation> {
    const unauthenticated = await options.fetch(`${base}/`, { redirect: 'manual' })
    const localPort401 = unauthenticated.status === 401
    const [version, processPath] = await Promise.all([options.versionOf(target), options.processPath()])
    /** An observation that stops before the authenticated checks. */
    const refused = (): HealthGateObservation => ({
      version,
      localPort401,
      processPath,
      requiredPluginsActive: options.requiredPluginsActive(),
      imageUploadOk: false,
      clientBundlesOk: false,
    })
    if (!localPort401) return refused()
    const cookie = await signIn()
    if (cookie === null) return refused()
    const imageUploadOk = await uploadOnce(cookie)
    const clientBundlesOk = await bundlesLoad(cookie)
    return {
      version,
      localPort401,
      processPath,
      requiredPluginsActive: options.requiredPluginsActive(),
      imageUploadOk,
      clientBundlesOk,
    }
  }
}
