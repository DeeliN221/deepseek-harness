/** Worker-facing tool for structured project task progress, results, blockers and questions. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ProjectTaskLedger } from './task-ledger.ts'

const REPORT_STATES = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'] as const

/**
 * Register `project_task_report` for Sessions that were started by `dispatch_project`.
 * @param ctx - Plugin context owning the tool registry.
 * @param ledger - Durable task ledger that stores and relays reports.
 */
export function registerProjectTaskReport(ctx: Context, ledger: ProjectTaskLedger): void {
  ctx.tools.register(defineTool({
    name: 'project_task_report',
    description: 'Report the state of the dispatched project task this Session is executing. Use progress for internal updates, waiting when idle, ready for a reviewed result, blocked or failed when a person must act, and dropped when nothing needs doing. Pass question for a decision you need from the delegating Session; omit question to keep the existing one, or pass an empty string to clear it.',
    parameters: {
      state: {
        type: 'string',
        required: true,
        enum: [...REPORT_STATES],
        description: 'progress, waiting, ready, blocked, failed, or dropped.',
      },
      summary: {
        type: 'string',
        required: true,
        description: 'Concise, factual summary of what changed, what was verified, and what remains.',
      },
      question: {
        type: 'string',
        description: 'One concrete question for the delegating Session. Omit to keep the current question, or pass an empty string to clear it. A ready report cannot carry a question.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reported: { type: 'boolean', required: true, const: true },
          state: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    presentCall: args => ({
      card: 'generic',
      kind: 'other',
      title: 'Report project task',
      rawInput: args.state,
      content: [
        { type: 'text', text: args.summary },
        ...(args.question === undefined || args.question === '' ? [] : [{ type: 'text' as const, text: args.question }]),
      ],
    }),
    async execute(args, { agent }) {
      if (agent === undefined) throw new ToolContextUnavailableError('project_task_report requires a calling agent')
      if (args.summary.trim() === '') throw new ToolArgsError(['summary must contain text'])
      if (args.state === 'ready' && args.question !== undefined && args.question.trim() !== '') {
        throw new ToolArgsError(['a ready report cannot carry a question'])
      }
      const view = await ledger.reportWorkerTask(agent.id, {
        state: args.state,
        summary: args.summary,
        question: args.question,
      })
      if (view === undefined) {
        throw new ToolContextUnavailableError('project_task_report requires a session dispatched by dispatch_project')
      }
      return { reported: true as const, state: args.state }
    },
  }))
}
