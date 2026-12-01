/** The read-only status route the release panel fetches. @module @deepseek-ai/dsh-release-switcher/http-route */

import type { ReleaseStatus } from '@deepseek-ai/dsh-release-ledger'

/** Authenticated path the panel reads this device's release position from. */
export const RELEASE_STATUS_PATH = '/api/release/status'

/** Browser-relative form of {@link RELEASE_STATUS_PATH}. */
export const RELEASE_STATUS_ROUTE = RELEASE_STATUS_PATH.slice(1)

/** Authenticated path a queued switch is submitted to. */
export const RELEASE_SWITCH_PATH = '/api/release/switch'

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

/** What the switch route needs from the service behind it. */
export interface SwitchSource {
  /** Record a pending switch to one set and report the intent it wrote. */
  queueSwitch(targetSetId: string): Promise<{ readonly id: string; readonly phase: string }>
}

/**
 * Queue one switch.
 *
 * The route never restarts the host: it records the intent and answers 202, and
 * the restart that follows is what makes the pending intent take effect on the
 * next start. Answering only after a restart would have to survive the process
 * that is writing the answer.
 * @param source - service that records the intent.
 * @param request - HTTP request from Connection.
 * @returns the recorded intent, or a refusal.
 */
export async function handleSwitchHttp(source: SwitchSource, request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { allow: 'POST' } })
  }
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response(JSON.stringify({ ok: false, error: { code: 'release/bad-request', message: 'body must be JSON' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }
  const target = (body as { targetSetId?: unknown }).targetSetId
  if (typeof target !== 'string' || target === '') {
    return new Response(JSON.stringify({ ok: false, error: { code: 'release/bad-request', message: 'targetSetId is required' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }
  try {
    const intent = await source.queueSwitch(target)
    return new Response(JSON.stringify({ ok: true, intent }), {
      status: 202, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      error: { code: 'release/switch-refused', message: (error as Error).message },
    }), { status: 409, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  }
}
