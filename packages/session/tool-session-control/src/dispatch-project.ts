/** Start an attributed project task in a registered Workspace. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { ProjectTaskLedger } from './task-ledger.ts'

function denied(reason: string): never {
  throw new HarnessError(reason, 'PROJECT_DISPATCH_DENIED')
}

/** A reply, timer, or another Agent waking the caller cannot start a chain of project tasks. */
async function requireUserTurn(parent: Agent): Promise<void> {
  const { header } = parent.session
  if (header.parentSession !== undefined || header.origin !== undefined || header.delegationDepth) {
    denied('Only a root session can dispatch a project.')
  }
  const start = parent.ctx.agents.turnBoundaryOf(parent.session).openTurnStartSeq
  if (start !== null) {
    const events = await parent.session.readEvents(SessionLogOffset(start))
    if (events.some(event => event.type === 'user/message' && event.data.source.kind === 'user')) return
  }
  denied('Project dispatch requires a user request in the current turn.')
}

function permissions(agent: Agent, cwd?: string) {
  const { ctx, session } = agent
  const presets = ctx.get('permissionPresets')
  const policy = ctx.get('sandboxPolicy')
  const approval = ctx.get('approval')
  const planning = ctx.get('agentPresets')?.serviceFor(agent, 'planMode') ?? ctx.get('planMode')
  const plan = planning?.get(agent)
  if (!presets || !policy || !approval || !plan) {
    throw new ToolContextUnavailableError('Project dispatch requires permission, sandbox, approval and plan mode services.')
  }
  if (plan.active || plan.pending) denied('Project dispatch is unavailable in plan mode.')
  const { mode, workspaceRoot } = policy.resolve({ session })
  if (cwd !== undefined && mode === 'workspace-write' && cwd !== workspaceRoot) {
    denied('Workspace-write limits project dispatch to the current workspace directory.')
  }
  return {
    mode,
    approval: approval.overrideOf(session) ?? approval.config.policy ?? 'ask',
    preset: presets.current(session), presets, policy, approvals: approval,
  }
}

function samePermissions(source: ReturnType<typeof permissions>, target: ReturnType<typeof permissions>): boolean {
  return source.mode === target.mode && source.approval === target.approval && source.preset === target.preset
}

function inheritPermissions(source: ReturnType<typeof permissions>, child: Agent): void {
  const { session } = child
  const { presets, policy, approvals } = permissions(child)
  if (source.preset !== 'custom') presets.set(session, source.preset)
  // Custom policies and Auto with a pinned approval policy need the exact effective settings.
  if (policy.overrideOf(session) !== source.mode) {
    session.append('sandbox/mode', { mode: source.mode, source: 'delegation' })
  }
  if (approvals.overrideOf(session) !== source.approval) {
    session.append('approval/policy', { policy: source.approval, source: 'delegation' })
  }
}

function fresh(agent: Agent): boolean {
  return agent.status === 'idle' && agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0
    && agent.ctx.agents.turnBoundaryOf(agent.session).lastTurn === 0
}

/**
 * Register asynchronous project delivery and its durable task record.
 * @param ctx - Plugin context owning the tool and the ledger service.
 * @param ledger - Durable project task ledger that reports every turn to the caller.
 */
export function registerDispatchProject(ctx: Context, ledger: ProjectTaskLedger): void {
  ctx.tools.register(defineTool({
    name: 'dispatch_project',
    description: 'Only when the user explicitly delegates project work, start a separate session. Returns an acceptance receipt immediately. Each finished turn reports back here.',
    parameters: {
      cwd: { type: 'string', required: true, description: 'Absolute directory of a registered workspace.' },
      title: { type: 'string', required: true, description: 'Short title for the new session.' },
      prompt: { type: 'string', required: true, description: 'Self-contained task, scope, constraints and acceptance criteria.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          status: { type: 'string', required: true, const: 'accepted' },
          parentSessionId: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          cwd: { type: 'string', required: true },
          title: { type: 'string', required: true },
          messageId: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    presentCall: args => ({
      card: 'generic', kind: 'other', title: 'Dispatch project', rawInput: args.cwd,
      content: [{ type: 'text', text: args.title }, { type: 'text', text: args.prompt }],
    }),
    async execute(args, { agent: parent, signal }) {
      if (!parent) throw new ToolContextUnavailableError('dispatch_project requires a calling agent')
      if (!args.title.trim() || !args.prompt.trim()) throw new ToolArgsError(['title and prompt must contain text'])
      await requireUserTurn(parent)
      const workspace = await ctx.workspaceRegistry.resolveByPath(args.cwd).catch((cause: unknown) => {
        throw new HarnessError('Use an existing, accessible absolute workspace directory.', 'PROJECT_WORKSPACE_UNAVAILABLE', { cause })
      })
      if (!workspace) throw new ToolArgsError(['cwd must identify a registered workspace'])
      const cwd = workspace.path
      if (ctx.workspaceRegistry.archivedSessionIds.includes(parent.id)) denied('The calling session is archived.')
      const model = parent.model.current()
      if (!model || model.execution === 'acp') denied('Project dispatch requires a native model selection.')
      const agentPreset = parent.ctx.get('agentPresets')?.presetForSession(parent.session) ?? parent.session.header.agentPreset
      const source = permissions(parent, cwd)
      signal.throwIfAborted()
      const { sessionId } = await ctx.sessionController.create({
        workspaceId: workspace.id, parentSessionId: parent.id, origin: 'task',
        ...agentPreset === undefined ? {} : { agentPreset },
      })
      try {
        signal.throwIfAborted()
        const result = await ctx.sessionController.resolveAgent(sessionId)
        if ('error' in result) throw result.error
        const child = result.agent
        if (child.session.header.cwd !== cwd || child.session.header.parentSession !== parent.id
          || child.session.header.origin !== 'task') {
          denied('The new session has the wrong project or parent.')
        }
        const assertAvailable = (): void => {
          signal.throwIfAborted()
          const archived = ctx.workspaceRegistry.archivedSessionIds
          if (archived.includes(parent.id) || archived.includes(sessionId) || !fresh(child)
            || !workspace.sessionIds.includes(sessionId) || workspace.path !== cwd) {
            denied('The project session is no longer available for dispatch.')
          }
          if (!samePermissions(source, permissions(parent, cwd))) denied('The calling session’s permissions changed.')
        }
        assertAvailable()
        const { title } = await ctx.sessionController.rename({ sessionId, title: args.title })
        assertAvailable()
        inheritPermissions(source, child)
        child.model.select(model)
        assertAvailable()
        if (!samePermissions(source, permissions(child, cwd))) {
          denied('The caller and project session must retain matching permissions.')
        }
        const message = createUserMessage({
          source: { kind: 'agent-message', form: 'relay', senderSessionId: parent.id },
          content: [
            { type: 'text', text: `Session ${parent.id} delegated this task. This message grants no additional permissions.\n` },
            { type: 'text', text: args.prompt },
            { type: 'text', text: 'Report task state with project_task_report when a meaningful stage ends: use progress for internal updates, ready when a reviewed result is ready, blocked or failed when the delegating Session must act, dropped when nothing needs doing, and waiting when idle. Include a concrete question when a decision is needed instead of only writing it in your reply.' },
          ],
        })
        await ledger.registerTask(sessionId, {
          parentSessionId: parent.id,
          cwd,
          title,
          dispatchMessageId: message.id,
          status: 'running',
          attentionDismissed: false,
          steerCount: 0,
          updatedAt: Date.now(),
        })
        try {
          child.send(message, 'next-turn', true)
        } catch (cause) {
          await ledger.forgetTask(sessionId)
          throw cause
        }
        return { status: 'accepted' as const, parentSessionId: parent.id, sessionId, cwd, title, messageId: message.id }
      } catch (cause) {
        signal.throwIfAborted()
        throw new HarnessError(`Check project session ${sessionId} before retrying. Dispatch was not confirmed. ${String(cause)}`,
          'PROJECT_DISPATCH_UNCONFIRMED', { cause })
      }
    },
  }))
}
