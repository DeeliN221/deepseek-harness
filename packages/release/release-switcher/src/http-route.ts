/** The read-only status route the release panel fetches. @module @deepseek-ai/dsh-release-switcher/http-route */

import type { ReleaseStatus } from '@deepseek-ai/dsh-release-ledger'

/** Authenticated path the panel reads this device's release position from. */
export const RELEASE_STATUS_PATH = '/api/release/status'

/** Browser-relative form of {@link RELEASE_STATUS_PATH}. */
export const RELEASE_STATUS_ROUTE = RELEASE_STATUS_PATH.slice(1)

/** What the route needs from the service behind it. */
export interface StatusSource {
  /** Current position and listings for this device. */
  status(): Promise<ReleaseStatus>
}

/**
 * Answer one status request.
 *
 * The route is read-only on purpose: switching restarts the process serving
 * this response, so it is driven from a queued intent rather than from a
 * request that would otherwise have to survive its own host restarting.
 * @param source - service that derives the position from disk and the ledger.
 * @param request - HTTP request from Connection.
 * @returns JSON status, or a method/error response.
 */
export async function handleStatusHttp(source: StatusSource, request: Request): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { allow: 'GET' } })
  }
  try {
    const status = await source.status()
    return new Response(JSON.stringify(status), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      error: { code: 'release/status-failed', message: (error as Error).message },
    }), { status: 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  }
}
