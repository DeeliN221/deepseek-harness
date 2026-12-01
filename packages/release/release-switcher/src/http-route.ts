/** The read-only status route the release panel fetches. @module @deepseek-ai/dsh-release-switcher/http-route */

import type { ReleaseStatus } from '@deepseek-ai/dsh-release-ledger'
import type { IntentPhase } from './intent.ts'

/** Authenticated path the panel reads this device's release position from. */
export const RELEASE_STATUS_PATH = '/api/release/status'

/** Browser-relative form of {@link RELEASE_STATUS_PATH}. */
export const RELEASE_STATUS_ROUTE = RELEASE_STATUS_PATH.slice(1)

/** Authenticated path a queued switch is submitted to. */
export const RELEASE_SWITCH_PATH = '/api/release/switch'

/**
 * A switch a person can correct by choosing differently.
 *
 * The route answers 409 for these and 500 for everything else: "this set is not
 * installed here" and "the ledger could not be read" are different problems, and
 * a panel that showed the second as the first would send the reader looking in
 * the wrong place.
 */
export class SwitchRefusal extends Error {}

/** The status a panel renders: the position, plus the switch a restart will act on. */
export interface ReleaseStatusView extends ReleaseStatus {
  /** Whether this device can restart itself into another set. */
  readonly switching: boolean
  /** The pending switch, or `null` when this device is not mid-switch. */
  readonly pending: {
    /** Half of the transaction still to run. */
    readonly phase: IntentPhase
    /** Set the switch is moving to. */
    readonly targetSetId: string
    /** When the switch was requested. */
    readonly requestedAt: string
  } | null
  /** Why a pending intent exists but could not be read, or `null` when it was read or there is none. */
  readonly pendingError: string | null
}

/** What the route needs from the service behind it. */
export interface StatusSource {
  /** Current position, listings, and any pending switch for this device. */
  status(): Promise<ReleaseStatusView>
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
  /**
   * Start applying the intent that was just queued.
   *
   * It is called only after the answer exists, because applying restarts this
   * process: a trigger that ran first would take the answer down with it.
   */
  applyQueued(): void
}

/**
 * Queue one switch and start applying it.
 *
 * The route answers before the restart: it records the intent, builds the 202,
 * and only then lets the service schedule the activation and restart. Answering
 * after the restart would have to survive the process that was writing the
 * answer, which is the failure this ordering exists to avoid.
 * @param source - service that records the intent and applies it.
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
    const response = new Response(JSON.stringify({ ok: true, intent }), {
      status: 202, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
    source.applyQueued()
    return response
  } catch (error) {
    const refused = error instanceof SwitchRefusal
    return new Response(JSON.stringify({
      ok: false,
      error: {
        code: refused ? 'release/switch-refused' : 'release/switch-failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }), { status: refused ? 409 : 500, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  }
}
