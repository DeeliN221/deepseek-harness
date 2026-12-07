/**
 * The background-job Service Definition (`ctx.jobs`). It owns the contract for
 * job ids, session-scoped access, lifecycle state, the per-job output ring —
 * one bounded stream that the model consumes through a registry-kept cursor
 * and that any number of observers read at absolute byte offsets — and the
 * event stream announcing every commit, while producers retain their
 * execution resources. The process-local registry lives in
 * `@deepseek-ai/dsh-jobs-local`.
 * @module @deepseek-ai/dsh-jobs
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { installJobArchiveAdmission } from './archive-admission.ts'
import type { JobCompletionClaims, JobEvent, JobEvents, JobId, JobOutputRead, JobRead, JobSpec, JobView } from './types.ts'

export { JobId } from './brand.ts'
export { SNAPSHOT_FIELD_BUDGET_BYTES, boundSnapshotField, encodeJsonBytes, encodedTail, type BoundedSnapshotField } from './snapshot-text.ts'
export { JOB_ERROR_CODES, JobError, type JobErrorCode } from './error.ts'
export type {
  JobAppendOptions,
  JobChannel,
  JobChunk,
  JobCompletionClaims,
  JobEvent,
  JobEventFilter,
  JobEventListener,
  JobEvents,
  JobExecutionTimeout,
  JobHandle,
  JobHooks,
  JobKind,
  JobKindMap,
  JobOutcome,
  JobOutputRead,
  JobOutputSource,
  JobRead,
  JobRegisteredData,
  JobSettledData,
  JobSettleCause,
  JobSourceRead,
  JobSpec,
  JobStatus,
  JobToolCall,
  JobView,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    jobs: JobRegistry
  }
}

/**
 * Abstract background job registry. Subclass, implement the abstract members,
 * and load the subclass as a plugin — it registers as `ctx.jobs` (one
 * implementation per context; loading a second throws, which is cordis'
 * standard duplicate-service behavior).
 *
 * Implementations must honor these semantics:
 * - Registrations outlive producer and controller fibers. Owner and
 *   service disposal cancel live work and await compliant producers; a
 *   throwing teardown cancel force-fails only the record. Such settlements
 *   announce `cause: 'teardown'`, because a job whose owner is being destroyed
 *   has no reader left.
 * - Owned-job access is fenced by the owner's session id. Ids are
 *   predictable, so authorization — not secrecy — is the boundary.
 * - Settlement is first-wins: one terminal record, released waiters, then one
 *   round of contained event delivery, even against a late producer outcome.
 *   The `settled` event follows every released waiter and reports whether it
 *   released one (`awaited`), so a completion reporter can skip settlements a
 *   waiting caller already collected.
 * - A settled record stays listed until its owner's disposal, service
 *   disposal, or an explicit {@link remove} by a caller that collected the
 *   terminal state itself and never handed the id out.
 * - {@link start} refuses work while no attached job controller serves the
 *   spec's owner, so a producer cannot start work that owner cannot collect
 *   or stop. One registry serves every composition in the process, so this
 *   question — and event delivery under `{ owners: 'scope' }` — is
 *   owner-relative rather than process-wide: registrations made from an
 *   unscoped context serve every owner, and registrations made under an agent
 *   composition's scope serve exactly the agents composed under it.
 * - An optional executionTimeoutMs covers preparation and execution from start.
 *   Expiry latches executionTimeout, requests cancellation, and keeps stopping
 *   work admitted until its producer settles. Stop confirmation is independent
 *   of terminal status; a producer may explicitly report it as false.
 * - Every job owns one output ring. Pull sources named by the spec are pumped
 *   by the registry and drained once more before settlement; pushed appends
 *   land whole. The model's consuming cursor and observers' absolute offsets
 *   read the same bytes and never disturb each other.
 * - Ring retention is bounded. Appends past the live cap drop the oldest
 *   retained bytes; a reader below the retained window gets a lossy read,
 *   never an error. Settlement trims retention to the settled cap and ends
 *   the stream; the ring has no separate lifecycle.
 */
export abstract class JobRegistry extends Service {
  constructor(ctx: Context) {
    // `abstract` erases at runtime, so a composition row naming this package
    // would register a ctx.jobs with no method implementations and fail far
    // from the misconfiguration. Fail loud at load instead.
    if (new.target === JobRegistry) {
      throw new Error('@deepseek-ai/dsh-jobs is the abstract job registry seam; load an implementation such as @deepseek-ai/dsh-jobs-local instead')
    }
    super(ctx, 'jobs')
    // Archive admission: the Workspace registry asks what still runs for a
    // Session before hiding it; owned jobs answer here for every implementation.
    installJobArchiveAdmission(ctx, this)
  }

  /** Lifecycle and output events, filtered per subscription. */
  abstract readonly events: JobEvents

  /**
   * Preflight access, validation, owner cleanup, and implementation-owned
   * admission before starting and atomically registering work. Any preflight
   * rejection leaves no job id or execution resource. A throwing starter
   * leaves nothing registered; after it returns, registration cannot fail.
   * @param spec - job identity, owner, output sources, and synchronous starter.
   * @returns the registry-issued `<kind>-<short-uuid>` id.
   */
  abstract start(spec: JobSpec): JobId

  /**
   * List caller-owned and unowned jobs in registration order.
   * @param caller - reading session; omission sees only unowned jobs.
   * @returns fresh projections.
   */
  abstract list(caller?: SessionId): JobView[]

  /**
   * Project one job without changing its cursor. Throws for an unknown or
   * foreign job.
   * @param id - job to look up.
   * @param caller - reading session checked against the owner.
   * @returns a fresh projection.
   */
  abstract get(id: JobId, caller?: SessionId): JobView

  /**
   * Consume the ring from the model cursor and advance it to the current
   * total. After settlement the first read also carries the producer's
   * result. Throws for an unknown or foreign job.
   * @param id - job to read.
   * @param caller - reading session checked against the owner.
   * @returns the chunks since the cursor, the lossy flag, the result once, and the post-read projection.
   */
  abstract read(id: JobId, caller?: SessionId): JobRead

  /**
   * Preview the next consuming read without moving its cursor, when supported.
   * @param _id - job identifier.
   * @param _caller - owner session.
   * @returns the next read, or undefined when this implementation cannot preview.
   */
  previewRead(_id: JobId, _caller?: SessionId): JobRead | undefined { return undefined }

  /**
   * Commit a terminal preview only if the underlying read remains identical.
   * @param _id - job that was previewed.
   * @param _preview - exact preview to commit.
   * @param _caller - session requesting access.
   * @returns whether the preview was consumed without changing its contents.
   */
  commitPreviewRead(_id: JobId, _preview: JobRead, _caller?: SessionId): boolean { return false }

  /**
   * Read retained ring output without moving the model cursor. Resume with
   * a previous read's `next`; an offset inside a retained chunk returns the
   * whole chunk (its `at` may precede `from`). Throws for a negative or
   * non-integer offset, or an unknown or foreign job.
   * @param id - job to read.
   * @param from - absolute byte offset to read from (0 for the retained head).
   * @param caller - reading session checked against the owner.
   * @returns retained chunks overlapping `[from, total)`, the resume offset, and the lossy flag.
   */
  abstract readAt(id: JobId, from: number, caller?: SessionId): JobOutputRead

  /**
   * Request cancellation, then mark the job stopping. A producer throw
   * propagates without changing job state. A supplied reason is merged into
   * terminal `detail` when the job settles `killed`. Throws for an unknown
   * or foreign job.
   * @param id - job to cancel.
   * @param caller - killing session checked against the owner.
   * @param reason - cancellation reason forwarded verbatim to the producer.
   * @returns `requested` for live work, otherwise `already-finished`.
   */
  abstract kill(id: JobId, caller?: SessionId, reason?: string): 'requested' | 'already-finished'

  /**
   * Wait for settlement or timeout without cancelling the job. Caller abort
   * rejects only while the job is live; after settlement the terminal
   * projection wins. Rejects for an invalid timeout or an unknown or foreign
   * job.
   * @param id - job to wait for.
   * @param timeoutMs - positive finite wait bound in milliseconds.
   * @param caller - waiting session checked against the owner.
   * @param signal - optional cancellation of the wait itself.
   * @returns projection at settlement or timeout.
   */
  abstract wait(id: JobId, timeoutMs: number, caller?: SessionId, signal?: AbortSignal): Promise<JobView>

  /**
   * Drop one settled job's record from the visible set and announce
   * `removed`. For a caller that collected the terminal state through its own
   * {@link wait} and never handed the id to the model, such as a shell tool's
   * foreground call. Throws for a job that is still live, unknown, or foreign.
   * @param id - settled job to drop.
   * @param caller - removing session checked against the owner.
   */
  abstract remove(id: JobId, caller?: SessionId): void

  private readonly callbackRemovalChecks = new Set<(owner: Agent, id: JobId) => boolean>()
  /**
   * Register a synchronous check for a callback needing withdrawal.
   * @param listener - check invoked with the owner and job id; true means this callback needs withdrawal.
   * @returns disposer removing the check from the registry.
   */
  onCallbackRemovalCheck(listener: (owner: Agent, id: JobId) => boolean): () => void {
    this.callbackRemovalChecks.add(listener)
    return () => { this.callbackRemovalChecks.delete(listener) }
  }

  /**
   * Remove a foreground job; wait for callback withdrawal durability only if
   * a callback exists or a released read has a suppressed settlement.
   * @param id - settled foreground job.
   * @param caller - owning session, if any.
   */
  async removeForeground(id: JobId, caller?: SessionId): Promise<void> {
    const job = this.get(id, caller)
    const owner = job.owner === undefined ? undefined : this.ctx.get('agents')?.get(job.owner)
    if (job.owner !== undefined && owner === undefined) {
      throw new Error(`job ${id}: owner is unavailable; callback withdrawal cannot be confirmed`)
    }
    if (owner !== undefined && (this.completionClaims.suppressedSettlements.has(id)
      || [...this.callbackRemovalChecks].some(check => check(owner, id)))) {
      await this.removeDurably(id, caller)
    } else {
      this.remove(id, caller)
    }
  }

  private readonly durableRemovalPreparers = new Set<(owner: Agent, id: JobId) => boolean>()
  /**
   * Register synchronous callback withdrawal for durable removals.
   * @param listener - preparer invoked with the owner and job id; true means this owner was checked.
   * @returns disposer removing the preparer from the registry.
   */
  onDurableRemovalPrepare(listener: (owner: Agent, id: JobId) => boolean): () => void {
    this.durableRemovalPreparers.add(listener)
    return () => { this.durableRemovalPreparers.delete(listener) }
  }

  private readonly pendingDurableRemovals = new Map<JobId, { owner: Agent; caller: SessionId | undefined }>()
  private readonly durableRemovalRuns = new Map<JobId, { caller: SessionId | undefined; promise: Promise<void> }>()

  /**
   * Remove a settled job and acknowledge its owner's Session flush. Existing
   * synchronous remove stays available for callers that do not require durability.
   * Owned jobs require a live owner and active callback-withdrawal preparer.
   * On failure the same caller may retry this method to flush the pending removal;
   * a replacement owner is accepted only while it shares the same Session object.
   * @param id - settled job to remove.
   * @param caller - session authorized to remove the job.
   */
  async removeDurably(id: JobId, caller?: SessionId): Promise<void> {
    const running = this.durableRemovalRuns.get(id)
    if (running !== undefined) {
      if (running.caller !== caller) throw new Error(`job ${id}: durable removal belongs to another caller`)
      return running.promise
    }
    let pending = this.pendingDurableRemovals.get(id)
    if (pending !== undefined && pending.caller !== caller) throw new Error(`job ${id}: durable removal belongs to another caller`)
    if (pending !== undefined) {
      const current = this.ctx.get('agents')?.get(pending.owner.id)
      if (current !== undefined && current !== pending.owner && current.session === pending.owner.session) {
        pending = { owner: current, caller }
        this.pendingDurableRemovals.set(id, pending)
      }
    }
    if (pending === undefined) {
      const job = this.get(id, caller)
      if (job.owner === undefined) {
        this.remove(id, caller)
        return
      }
      const owner = this.ctx.get('agents')?.get(job.owner)
      if (owner === undefined) throw new Error(`job ${id}: owner must be live for durable removal`)
      pending = { owner, caller }
    }
    const removal = pending
    const promise = this.runAgentDeliveryTransaction(removal.owner, async () => {
      if (this.ctx.get('agents')?.get(removal.owner.id) !== removal.owner) {
        throw new Error(`job ${id}: owner changed before durable removal completed`)
      }
      if (!this.pendingDurableRemovals.has(id)) {
        const current = this.get(id, caller)
        if (current.status === 'running' || current.status === 'stopping') {
          throw new Error(`job ${id} is still running`)
        }
        let prepared = false
        for (const prepare of this.durableRemovalPreparers) {
          if (prepare(removal.owner, id)) prepared = true
        }
        if (!prepared) throw new Error(`job ${id}: durable removal requires an active callback withdrawal preparer`)
        this.remove(id, caller)
        this.pendingDurableRemovals.set(id, removal)
      }
      const sessions = this.ctx.get('sessions')
      if (sessions === undefined || !await sessions.flush(removal.owner.session)) {
        throw new Error(`job ${id}: durable removal flush was not acknowledged`)
      }
      this.pendingDurableRemovals.delete(id)
    })
    this.durableRemovalRuns.set(id, { caller, promise })
    try {
      await promise
    } finally {
      if (this.durableRemovalRuns.get(id)?.promise === promise) this.durableRemovalRuns.delete(id)
    }
  }

  /** Shared delivery claims across tool-jobs mounts on this registry. */
  readonly completionClaims: JobCompletionClaims = {
    killedByModel: new Set<JobId>(),
    releasedReads: new Map<JobId, { pending: number }>(),
    suppressedSettlements: new Map<JobId, Extract<JobEvent, { type: 'settled' }>>(),
  }

  private readonly deliveryQueues = new WeakMap<Agent, Promise<void>>()

  /**
   * Serialize async completion-delivery and recovery work per exact `Agent`
   * instance so concurrent settlements, multiple `tool-jobs` mounts, and
   * recovery do not race on session appends or inbox state. Queue entries are
   * owned by this registry instance and released with the `Agent` lifecycle.
   * @param agent - exact owning Agent whose delivery queue is serialized.
   * @param work - asynchronous delivery or recovery step.
   * @returns resolves or rejects with `work`'s outcome.
   */
  runAgentDeliveryTransaction<T>(agent: Agent, work: () => Promise<T>): Promise<T> {
    const prior = this.deliveryQueues.get(agent) ?? Promise.resolve()
    const run = prior.catch(() => {}).then(work)
    const tail = run.then(() => undefined, () => undefined)
    this.deliveryQueues.set(agent, tail)
    void tail.then(() => {
      if (this.deliveryQueues.get(agent) === tail) {
        this.deliveryQueues.delete(agent)
      }
    })
    return run
  }

  /**
   * Attach an effect-scoped controller that can read and stop jobs. It serves the
   * owners its registering context's scope covers, and {@link start} refuses an
   * owner no attached controller serves.
   * @param name - diagnostic label; duplicate names remain independent.
   * @returns disposer that detaches this controller.
   */
  abstract attachController(name: string): () => void
}

export default JobRegistry
