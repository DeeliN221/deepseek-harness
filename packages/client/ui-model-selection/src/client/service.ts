/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Per-session storage follows the client service pattern (InputTriggerService /
 * CommandUiRuntime): a lazy service-internal map whose entry is deleted by the
 * owning scope's disposer. The host `dsh-scope` ScopedLayers registry does
 * does not belong here: it derives scope from the host carrier mechanism
 * (object-keyed), while client scopes tag contexts with branded SessionId
 * strings, and it models global+shadow named registries — this is a
 * per-session singleton with no global layer to merge.
 */
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WeakMapWithValues } from '@deepseek-ai/dsh-util-values'
import { ModelCatalogDirectory } from './catalog.ts'
import { ModelDirectory } from './directory.ts'
import { attachmentBlocksSwitch } from './draft-guard.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelDirectories: ModelDirectoryResolver
  }
}

/** Live mutable state in one holder (service methods run behind the caller-ctx tracker). */
interface LiveState {
  /** Directories keyed by Client binding, removed by their scope disposer. */
  readonly directories: WeakMapWithValues<SessionBinding, ModelDirectory>
}

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ['sessions', 'remote', 'remote.session', 'remote.models', 'remote.subagents', 'uiWorkspace', 'locale']

  private readonly live: LiveState = { directories: new WeakMapWithValues() }
  private readonly catalog: ModelCatalogDirectory

  /**
   * @param ctx - owning root context (the service registers itself as `models`).
   */
  constructor(ctx: Context) {
    super(ctx, 'modelDirectories')
    this.catalog = new ModelCatalogDirectory(ctx)
    void this.catalog.load().catch(() => { /* selectors expose the shared error */ })
    ctx.on('connection/reset', () => {
      this.catalog.resetGeneration()
      for (const directory of this.live.directories.values) directory.resetConnected()
    })
    ctx.remote.$on('llm/adapters-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('llm/models-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('external-agents/catalog-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('settings/document-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('credentials/record-updated', () => { this.catalog.refresh() })
    ctx.remote.$on('credentials/reference-updated', () => { this.catalog.refresh() })
  }

  /**
   * Refuse a Session-replacing switch while the source composer still owns
   * runtime attachments. Text alone keeps its Session: the draft is persisted per
   * Session and the source Composer is untouched by the switch, while attachment
   * receipts are bound to this Session and would be stranded in the new one.
   * @param binding - source Session binding whose Composer state is inspected.
   * @returns user-facing refusal, or null when no attachment would be stranded.
   */
  switchBlockReason(binding: SessionBinding): string | null {
    try {
      const conversation = binding.ctx.get('conversation') as {
        readonly input?: { for(ctx: unknown): { readonly state: { getSnapshot(): unknown } } }
      } | undefined
      const input = conversation?.input?.for(binding.ctx)
      if (!attachmentBlocksSwitch(input?.state.getSnapshot())) return null
    } catch {
      // The guard must fail closed: an unreadable draft state cannot prove the
      // switch is safe, so keep the source Session and tell the user why.
      return this.ctx.locale.resolveText({
        zh: '无法确认当前草稿状态，已阻止切换以免丢失附件。',
        en: 'Could not verify the current draft, so the switch was blocked to avoid losing an attachment.',
      })
    }
    return this.ctx.locale.resolveText({
      zh: '当前会话仍有附件；切换引擎会换成新的会话，附件无法随之转移。请先发送或移除附件后再切换。',
      en: 'This session still has attachments, and switching engines opens a new session they cannot move to. Send or remove them first.',
    })
  }

  /**
   * Resolve the per-session shared directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory both entries share.
   */
  directoryFor(sessionId: SessionId): ModelDirectory {
    const { live } = this
    const sessions = this.ctx.sessions
    const actx = sessions.scope(sessionId)
    if (actx === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no scope`)
    const binding = sessions.binding(sessionId)
    if (binding === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no binding`)
    const existing = live.directories.get(binding)
    if (existing !== undefined) return existing
    const directory = new ModelDirectory(
      (selection) => {
        const address = sessions.subagentAddress(sessionId)
        return address === undefined
          ? this.ctx.remote.session.selectModel({ sessionId, ...selection, defer: true })
          : this.ctx.remote.subagents.selectModelByUser({
            childSessionId: sessionId, ...selection,
          })
      },
      sessionId,
      () => sessions.subagentAddress(sessionId),
      this.catalog,
      binding.session.projections.faceOf('modelSelection'),
      () => binding.session.getSnapshot().blank,
      (name, attributes) => this.ctx.get('productAnalytics')?.track(name, attributes),
      async (id) => {
        // Cross-engine selectModel returns the replacement Session id directly over RPC,
        // which can arrive before `api-session/added` lands on the `$events` stream.
        // Prime its projection metadata when absent so `sessions.retain(id)` never throws
        // `unknown session`.
        if (sessions.scope(id) === undefined && sessions.list.getSnapshot().byId[id] === undefined) {
          await sessions.refreshProjections(id).catch(() => {})
        }
        this.ctx.uiWorkspace.openSession(id)
      },
      (_selection, replacing) => replacing ? this.switchBlockReason(binding) : null,
    )
    live.directories.set(binding, directory)
    actx.effect(() => () => {
      directory.dispose()
      live.directories.delete(binding)
    }, 'ui-model-selection: session directory')
    return directory
  }
}
