/**
 * The host service a release panel reads: which sets this device carries, which
 * one it runs, and which one a one-step rollback would return to.
 *
 * @module @deepseek-ai/dsh-release-switcher/plugin
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  currentSet,
  discoverSets,
  readLedger,
  releaseStatus,
  type ReleaseStatus,
} from '@deepseek-ai/dsh-release-ledger'
import { RELEASE_STATUS_PATH, RELEASE_SWITCH_PATH, handleStatusHttp, handleSwitchHttp, type StatusSource, type SwitchSource } from './http-route.ts'
import { writeIntent, type SwitchIntent } from './intent.ts'

/** The route seam Connection provides; typed structurally so this package needs no client dependency. */
interface FetchRouteRegistry {
  register(route: {
    readonly path: string
    readonly methods: readonly string[]
    readonly fetch: (request: Request) => Promise<Response>
  }): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    releaseSwitcher: ReleaseSwitcher
  }
}

/** Where this device keeps its sets and its switch history. */
export interface ReleaseSwitcherConfig {
  /** Directory holding one subdirectory per materialized release set. */
  readonly setsRoot: string
  /** Path of the append-only switch ledger. */
  readonly ledgerPath: string
  /** Path of the pending-switch intent consumed by the next start. */
  readonly intentPath: string
}

/** Validate the two locations the service reads. */
export const Config: z<ReleaseSwitcherConfig> = z.object({
  setsRoot: z.string().required(),
  ledgerPath: z.string().required(),
  intentPath: z.string().required(),
})

/**
 * Read-only view of this device's release position.
 *
 * Switching itself is not offered here: it restarts the host, so the caller
 * that performs it owns the health gate and the rollback decision. A panel that
 * could restart the process it is rendered by from an ordinary request would be
 * one bug away from locking the device out.
 */
export class ReleaseSwitcher extends Service implements StatusSource, SwitchSource {
  static inject = ['connection']

  private readonly config: ReleaseSwitcherConfig

  /**
   * Mount the service on its context.
   * @param ctx - owning context.
   * @param config - sets directory and ledger path.
   */
  constructor(ctx: Context, config: ReleaseSwitcherConfig) {
    super(ctx, 'releaseSwitcher')
    this.config = config
    ctx.effect(
      () => (ctx as unknown as { connection: { fetch: FetchRouteRegistry } }).connection.fetch.register({
        path: RELEASE_STATUS_PATH,
        methods: ['GET'],
        fetch: (request: Request) => handleStatusHttp(this, request),
      }),
      'release-switcher: status route',
    )
    ctx.effect(
      () => (ctx as unknown as { connection: { fetch: FetchRouteRegistry } }).connection.fetch.register({
        path: RELEASE_SWITCH_PATH,
        methods: ['POST'],
        fetch: (request: Request) => handleSwitchHttp(this, request),
      }),
      'release-switcher: switch route',
    )
  }

  /**
   * Discover the sets on this device and derive its position from the ledger.
   *
   * A missing directory or ledger is an empty result rather than an error: a
   * device that has never switched still has to render a panel.
   * @returns the status a panel lists.
   */
  /**
   * Record a pending switch to one set.
   *
   * The set must already be materialized under the sets root, named after its
   * own identity. Nothing here restarts the host: the recorded intent is what
   * the next start acts on, which is what lets the switch survive the restart it
   * causes.
   * @param targetSetId - identity of the set to switch to.
   * @returns the intent that was written.
   * @throws Error when that set is not materialized on this device.
   */
  async queueSwitch(targetSetId: string): Promise<{ readonly id: string; readonly phase: string }> {
    const [inventory, ledger] = await Promise.all([
      discoverSets(this.config.setsRoot),
      readLedger(this.config.ledgerPath),
    ])
    const target = inventory.sets.find(set => set.id === targetSetId)
    if (target === undefined) throw new Error(`target set ${targetSetId} is not materialized on this device`)
    const runningId = currentSet(ledger.entries)
    const previous = runningId === null ? undefined : inventory.sets.find(set => set.id === runningId)
    const intent: SwitchIntent = {
      schemaVersion: 1,
      phase: 'judge',
      device: 'this-device',
      actor: 'ui',
      target: { id: target.id, setRoot: `${this.config.setsRoot}/${target.id}` },
      previous: previous === undefined ? null : { id: previous.id, setRoot: `${this.config.setsRoot}/${previous.id}` },
      requestedAt: new Date().toISOString(),
      targetVersion: target.version,
      logPath: null,
      manifestSha256: target.manifestSha256,
      profileSha256: target.profileSha256,
      filteredPlugins: [],
    }
    await writeIntent(this.config.intentPath, intent)
    return { id: intent.target.id, phase: intent.phase }
  }

  async status(): Promise<ReleaseStatus> {
    const [inventory, ledger] = await Promise.all([
      discoverSets(this.config.setsRoot),
      readLedger(this.config.ledgerPath),
    ])
    return releaseStatus(inventory, ledger)
  }
}

export default ReleaseSwitcher
