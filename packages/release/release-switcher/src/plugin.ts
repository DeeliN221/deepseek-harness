/**
 * The host service a release panel reads: which sets this device carries, which
 * one it runs, and which one a one-step rollback would return to.
 *
 * Switching is split across the restart it causes, so the service owns three
 * pieces of one transaction: a request records an intent, this process pins the
 * unit at the target and restarts, and the process that comes up judges what it
 * sees and either commits or points back. The judgement and both device effects
 * live in modules of their own, so the service only assembles them.
 *
 * @module @deepseek-ai/dsh-release-switcher/plugin
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  appendEntry,
  currentSet,
  discoverSets,
  readLedger,
  releaseStatus,
  type HealthGateObservation,
  type ReleaseStatus,
} from '@deepseek-ai/dsh-release-ledger'
import {
  RELEASE_STATUS_PATH,
  RELEASE_SWITCH_PATH,
  handleStatusHttp,
  handleSwitchHttp,
  type ReleaseStatusView,
  type StatusSource,
  type SwitchSource,
} from './http-route.ts'
import { applySwitch, type DriverPorts } from './driver.ts'
import {
  activateUnit,
  launchedFrom,
  ownVersion,
  probeFetch,
  readLaunchToken,
  restartUnit,
  runCommand,
} from './host.ts'
import { clearIntent, readIntent, writeIntent, type SwitchIntent } from './intent.ts'
import { resumeOnStartup, type ResumeBootPorts } from './resume-boot.ts'
import { createSelfProbe } from './self-probe.ts'

/** The loopback origin the running host advertises; typed structurally so this package needs no host dependency. */
interface WebServerSurface {
  /** Root URL local clients use to reach the bound listener. */
  getOrigin(): string
}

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

/** Where this device keeps its sets, its switch history, and the unit that runs them. */
export interface ReleaseSwitcherConfig {
  /** Directory holding one subdirectory per materialized release set. */
  readonly setsRoot: string
  /** Path of the append-only switch ledger. */
  readonly ledgerPath: string
  /** Path of the pending-switch intent consumed by the next start. */
  readonly intentPath: string
  /** Absolute path of the unit that decides which set starts; omitted keeps the service read-only. */
  readonly unitPath?: string
  /** Unit name systemctl addresses, such as `dsh`; required together with `unitPath`. */
  readonly unitName?: string
  /** Whether that unit is a `systemctl --user` unit or a machine-wide one. */
  readonly unitScope?: 'user' | 'system'
  /** File a launcher wrote this process's authenticated URL to; omitted leaves the authenticated checks unmet. */
  readonly launchUrlFile?: string
  /** Session the upload gate writes into; omitted leaves that criterion unmet. */
  readonly probeSessionId?: string
  /** Delay between the 202 answer and the restart, so the response leaves the socket. */
  readonly applyDelayMs?: number
  /** How long a resumed start waits for the listener before it gives up and logs. */
  readonly startupWaitMs?: number
}

/** Validate the three locations every device needs, and the optional switching seam. */
export const Config: z<ReleaseSwitcherConfig> = z.object({
  setsRoot: z.string().required(),
  ledgerPath: z.string().required(),
  intentPath: z.string().required(),
  unitPath: z.string(),
  unitName: z.string(),
  unitScope: z.union([z.const('user'), z.const('system')]).default('user'),
  launchUrlFile: z.string(),
  probeSessionId: z.string(),
  applyDelayMs: z.natural().default(300),
  startupWaitMs: z.natural().default(45_000),
})

/** Sleep helper, so a start can wait for its own listener without blocking the loop. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Read-only view of this device's release position, plus the three actions a
 * panel needs: queue a switch, apply the queued one, and finish an inherited one.
 */
export class ReleaseSwitcher extends Service implements StatusSource, SwitchSource {
  static inject = ['connection']

  private readonly config: ReleaseSwitcherConfig
  private pending: SwitchIntent | null = null

  /**
   * Mount the service on its context.
   * @param ctx - owning context.
   * @param config - sets directory, ledger path, intent path, and the optional unit.
   */
  constructor(ctx: Context, config: ReleaseSwitcherConfig) {
    super(ctx, 'releaseSwitcher')
    this.config = config
    this.scheduleResume(ctx)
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
   * Whether this device may act on a switch request.
   *
   * Restarting is not enough: a host that cannot observe its own web surface
   * would commit or roll back blind, so a request is refused until the unit, the
   * launch token file, and the probe session are all configured.
   */
  get switching(): boolean {
    return this.canRestart
      && this.config.launchUrlFile !== undefined
      && this.config.probeSessionId !== undefined
  }

  /** Whether this device can restart itself into another set at all. */
  private get canRestart(): boolean {
    return this.config.unitPath !== undefined && this.config.unitName !== undefined
  }

  /**
   * Record a pending switch to one set.
   *
   * The set must already be materialized under the sets root, named after its
   * own identity. Nothing here restarts the host: the recorded intent is what
   * the next start acts on, which is what lets the switch survive the restart it
   * causes.
   * @param targetSetId - identity of the set to switch to.
   * @returns the intent that was written.
   * @throws Error when switching is not configured, or that set is not materialized here.
   */
  async queueSwitch(targetSetId: string): Promise<{ readonly id: string; readonly phase: string }> {
    if (!this.switching) {
      throw new Error('switching needs a unit, a launch token file, and a probe session on this device')
    }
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
      device: this.deviceName(),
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
    this.pending = intent
    return { id: intent.target.id, phase: intent.phase }
  }

  /**
   * Apply the intent this process just queued.
   *
   * The caller has already answered the request; the restart is scheduled one
   * macrotask later so the 202 can leave the socket, and it is the only thing
   * this method does that a caller cannot see the end of.
   */
  applyQueued(): void {
    const intent = this.pending
    if (intent === null || !this.canRestart) return
    this.pending = null
    setTimeout(() => { void this.apply(intent) }, this.config.applyDelayMs ?? 300)
  }

  /**
   * Derive the status a panel lists, plus the pending switch it must show.
   * @returns the position, the listings, and the intent a restart will act on.
   */
  async status(): Promise<ReleaseStatusView> {
    const [inventory, ledger, pending] = await Promise.all([
      discoverSets(this.config.setsRoot),
      readLedger(this.config.ledgerPath),
      readIntent(this.config.intentPath).catch(() => null),
    ])
    const status: ReleaseStatus = releaseStatus(inventory, ledger)
    return {
      ...status,
      switching: this.switching,
      pending: pending === null ? null : { phase: pending.phase, targetSetId: pending.target.id, requestedAt: pending.requestedAt },
    }
  }

  /**
   * Pin the unit at the queued target and restart into it.
   * @param intent - the switch the request queued.
   */
  private async apply(intent: SwitchIntent): Promise<void> {
    const result = await applySwitch(intent, this.driverPorts())
    if (result.kind === 'refused') this.ctx.logger.warn(result.reason)
  }

  /**
   * The host effects of applying and of resuming a switch.
   * @returns ports that touch the unit, the service manager, and the ledger.
   */
  private driverPorts(): DriverPorts {
    const unit = this.unitOptions()
    return {
      activate: async (target) => { await activateUnit(unit, target) },
      restart: async () => { await restartUnit(unit) },
      append: async (entry) => { await appendEntry(this.config.ledgerPath, entry) },
      clear: async () => { await clearIntent(this.config.intentPath) },
      log: (message) => { this.ctx.logger.info(message) },
    }
  }

  /**
   * The unit this device switches, validated once.
   * @returns the unit path, name, scope, and the command runner.
   * @throws Error when switching is not configured.
   */
  private unitOptions(): { unitPath: string; unitName: string; scope: 'user' | 'system'; run: typeof runCommand } {
    const { unitPath, unitName } = this.config
    if (unitPath === undefined || unitName === undefined) throw new Error('switching is not configured on this device')
    return { unitPath, unitName, scope: this.config.unitScope ?? 'user', run: runCommand }
  }

  /**
   * The device name a ledger entry records.
   *
   * The launcher sets the device identity for the whole instance; a process
   * without it reports `this-device` rather than inventing a host name, because
   * the ledger is compared across devices.
   * @returns the configured device name, or `this-device`.
   */
  private deviceName(): string {
    return process.env.DSH_DEVICE_NAME ?? process.env.DSH_MEMORY_DEVICE_ID ?? 'this-device'
  }

  /**
   * Finish the switch this start inherited, if it inherited one.
   *
   * The pass waits for the listener and the launcher's token file because a
   * judgement made before the host can answer its own HTTP surface proves
   * nothing. A pass that cannot observe its own device leaves the intent in
   * place and logs why, so a device whose launcher never wrote a token shows one
   * line instead of a silent half-switch.
   * @param ctx - owning context, kept alive for the pass by an effect.
   */
  private scheduleResume(ctx: Context): void {
    if (!this.canRestart) return
    const lifetime = new AbortController()
    ctx.effect(() => () => { lifetime.abort() }, 'release-switcher: resume pass')
    void (async () => {
      const intent = await readIntent(this.config.intentPath)
      if (intent === null) return
      const ports = await this.resumePorts(ctx, lifetime.signal)
      if (ports === null) return
      const outcome = await resumeOnStartup(intent, ports)
      if (outcome.kind === 'idle') return
      this.ctx.logger.info(`release switch: ${outcome.kind}`)
    })().catch((error: unknown) => {
      this.ctx.logger.warn(`release switch resume failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * Wait until this host can observe itself, then build the resume ports.
   * @param ctx - owning context.
   * @param signal - cancellation for the wait.
   * @returns the ports, or `null` when the host never became observable.
   */
  private async resumePorts(ctx: Context, signal: AbortSignal): Promise<ResumeBootPorts | null> {
    const waited = await this.observable(ctx, signal)
    if (waited === null) {
      this.ctx.logger.warn('release switch resume: this host never became observable; leaving the intent for the next start')
      return null
    }
    const probe = createSelfProbe({
      origin: waited.origin,
      launchToken: waited.token,
      sessionId: this.config.probeSessionId ?? null,
      version: await ownVersion(),
      processPath: await launchedFrom(),
      // A token only exchanges after the startup audit passed and the URL line
      // was printed, so reaching here is the evidence that every required plugin
      // settled; a failed one aborts startup and no token is ever accepted.
      requiredPluginsActive: true,
      fetch: probeFetch,
    })
    const unit = this.unitOptions()
    return {
      probe: () => this.probeThenSettle(probe),
      activate: async (target) => { await activateUnit(unit, target) },
      restart: async () => { await restartUnit(unit) },
      append: async (entry) => { await appendEntry(this.config.ledgerPath, entry) },
      writeIntent: async (intent) => { await writeIntent(this.config.intentPath, intent) },
      clearIntent: async () => { await clearIntent(this.config.intentPath) },
      log: (message) => { this.ctx.logger.info(message) },
    }
  }

  /**
   * Observe the host, retrying before a failure is taken as final.
   *
   * The restarted process answers its own HTTP surface a moment before every
   * client bundle is served, and a gate that ran once at that instant would roll
   * a healthy switch back. Only the last observation decides; a probe that
   * eventually passes is not retried further.
   * @param probe - the self probe to run.
   * @returns the first healthy observation, otherwise the last one.
   */
  private async probeThenSettle(probe: () => Promise<HealthGateObservation>): Promise<HealthGateObservation> {
    const attempts = 3
    let last = await probe()
    for (let attempt = 1; attempt < attempts; attempt += 1) {
      if (this.healthy(last)) return last
      await sleep(1_000)
      last = await probe()
    }
    return last
  }

  /**
   * Whether an observation satisfies every gate criterion.
   * @param observation - what the probe saw.
   * @returns whether the gate would pass.
   */
  private healthy(observation: HealthGateObservation): boolean {
    return observation.localPort401
      && observation.requiredPluginsActive
      && observation.imageUploadOk
      && observation.clientBundlesOk
      && observation.version !== ''
      && observation.processPath !== ''
  }

  /**
   * Poll until the listener has an origin and a launch token is readable.
   *
   * Both facts arrive after this plugin mounts: the listener binds later, and the
   * launcher writes the token file from the URL the host prints. The token is
   * only accepted once it exchanges for a cookie, which is what proves the URL
   * line belongs to this start rather than the last one; that line is printed
   * only after the startup audit passed, so a successful exchange also means
   * every required plugin settled.
   * @param ctx - owning context.
   * @param signal - cancellation for the wait.
   * @returns the origin and a token that this listener accepts, or `null` after `startupWaitMs`.
   */
  private async observable(ctx: Context, signal: AbortSignal): Promise<{ origin: string; token: string } | null> {
    const loader = ctx.get('loader') as { await?: () => Promise<void> } | undefined
    await loader?.await?.()
    const deadline = Date.now() + (this.config.startupWaitMs ?? 45_000)
    while (!signal.aborted && Date.now() < deadline) {
      const origin = this.listenerOrigin(ctx)
      if (origin !== null) {
        const token = await readLaunchToken(this.config.launchUrlFile)
        if (token !== null && await this.exchanges(origin, token)) return { origin, token }
      }
      await sleep(250)
    }
    return null
  }

  /**
   * The listener's own origin, if it has bound a port.
   * @param ctx - owning context.
   * @returns the origin, or `null` before the listener binds.
   */
  private listenerOrigin(ctx: Context): string | null {
    const server = ctx.get('webServer') as WebServerSurface | undefined
    if (server === undefined) return null
    try {
      return server.getOrigin()
    } catch {
      return null
    }
  }

  /**
   * Ask the listener to accept a launch token.
   * @param origin - loopback origin.
   * @param token - token read from the launcher's file.
   * @returns whether the exchange minted a cookie.
   */
  private async exchanges(origin: string, token: string): Promise<boolean> {
    try {
      const response = await probeFetch(`${origin}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
      return response.status === 303 && response.header('set-cookie') !== null
    } catch {
      return false
    }
  }
}

export default ReleaseSwitcher
