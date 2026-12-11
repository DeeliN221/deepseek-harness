/** Optional full-Agent execution integration; never an LLM adapter registration. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ModelCatalogSource } from '@deepseek-ai/dsh-api-settings-controller'
import type { ModelCatalogFailure, ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { SessionPromptRequest, SessionSelectModelRequest, SessionSelectModelValue } from './types.ts'

/** Full-Agent runtimes contributing catalog entries and confirmed selections. */
export interface ExternalAgents {
  /** Read advertised models and actionable engine failures without generating. */
  catalog(): Promise<{ groups: readonly ModelProviderGroup[]; failures: readonly ModelCatalogFailure[] }>
  /** Whether the runtime owns this selection or the existing Agent. */
  handlesSelection(agent: Agent, request: SessionSelectModelRequest): boolean
  /**
   * Confirm the actual engine choice. A runtime that defers cross-engine work
   * records the choice and returns it without a new Session; the next prompt
   * materializes the engine Session through {@link handoffPrompt}.
   */
  selectModel(agent: Agent, request: SessionSelectModelRequest): Promise<SessionSelectModelValue>
  /**
   * Materialize a recorded cross-engine choice before one prompt is admitted,
   * so an engine Session is created only by the message that needs it.
   * @param agent - Session the prompt addressed.
   * @param request - prompt about to be admitted, with its content and mode.
   * @returns the Agent that must run this prompt instead, or undefined to keep the Session.
   */
  handoffPrompt?(agent: Agent, request: SessionPromptRequest): Promise<{ agent: Agent; sessionId: SessionId } | undefined>
  /** Validate content and steering against the bound external Agent's capabilities. */
  validatePrompt(agent: Agent, request: SessionPromptRequest): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional full-Agent runtime contribution owned by an installed plugin. */
    externalAgents: ExternalAgents
  }
}

/**
 * Project the optional full-Agent runtimes into the shared model catalog: they
 * advertise through {@link ExternalAgents} instead of registering an LLM
 * provider, so the registry projection alone cannot list their models.
 * @param ctx - Host context that may or may not carry the optional service.
 * @returns the catalog contribution, empty when no runtime is installed.
 */
export function externalAgentCatalogSource(ctx: Context): ModelCatalogSource {
  return async () => {
    const external = ctx.get('externalAgents')
    return external === undefined ? { groups: [], failures: [] } : await external.catalog()
  }
}
