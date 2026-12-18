/** Durable admission for bounded Bash recovery attempts after execution timeouts. */
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { isSearchOnlyCommand } from './execution-policy.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Required identity linking a Bash job to recovery admission.
     * @param data - job identity, command/directory/environment fingerprint, and search classification when recorded.
     */
    'bash/execution-registered': { readonly jobId: JobId; readonly fingerprint: string; readonly searchOnly?: boolean }
    /**
     * Required timeout recovery consumption for a foreground command without a job.
     * @param data - command/directory/environment fingerprint that exhausted its foreground deadline.
     */
    'bash/execution-timeout': { readonly fingerprint: string }
  }
}

const stateSchema = z.object({
  jobs: z.record(z.string(), z.object({
    fingerprint: z.string(), timedOut: z.boolean(), unconfirmed: z.boolean(), searchOnly: z.boolean().optional(),
  })),
  timeouts: z.record(z.string(), z.number().int().nonnegative()),
  total: z.number().int().nonnegative(),
})
type AttemptState = z.infer<typeof stateSchema>

function consumeTimeout(state: AttemptState, fingerprint: string): AttemptState {
  return {
    ...state, timeouts: { ...state.timeouts, [fingerprint]: (state.timeouts[fingerprint] ?? 0) + 1 }, total: state.total + 1,
  }
}

/** Fold only live jobs and timeout counts since the last admitted user input. */
export const executionAttemptsDefinition = {
  key: 'bashExecutionAttempts', stateVersion: 2, stateSchema,
  init: (): AttemptState => ({ jobs: {}, timeouts: {}, total: 0 }),
  apply: (state, event) => {
    switch (event.type) {
      case 'user/message':
        return event.surfaceOp === 'append' && event.data.source.kind === 'user'
          ? { ...state, timeouts: {}, total: 0 } : state
      case 'bash/execution-registered':
        return { ...state, jobs: {
          ...state.jobs, [event.data.jobId]: {
            fingerprint: event.data.fingerprint, timedOut: false, unconfirmed: false,
            ...event.data.searchOnly === undefined ? {} : { searchOnly: event.data.searchOnly },
          },
        } }
      case 'bash/execution-timeout':
        return consumeTimeout(state, event.data.fingerprint)
      case 'job/resources-unconfirmed': {
        const job = state.jobs[event.data.jobId]
        return job === undefined ? state : { ...state, jobs: { ...state.jobs, [event.data.jobId]: { ...job, unconfirmed: true } } }
      }
      case 'job/execution-timeout': {
        const job = state.jobs[event.data.jobId]
        if (job === undefined || job.timedOut) return state
        const countTimeout = job.searchOnly ?? isSearchOnlyCommand(event.data.label)
        const next = countTimeout ? consumeTimeout(state, job.fingerprint) : state
        return {
          ...next,
          jobs: { ...state.jobs, [event.data.jobId]: { ...job, timedOut: true } },
        }
      }
      case 'job/settled': {
        const job = state.jobs[event.data.jobId]
        if (job === undefined) return state
        const countTimeout = !job.timedOut && event.data.executionTimeout !== undefined
          && (job.searchOnly ?? isSearchOnlyCommand(event.data.label))
        const next = countTimeout ? consumeTimeout(state, job.fingerprint) : state
        if (event.data.executionTimeout?.stopConfirmed === false || (job.unconfirmed && !event.data.producerReported)) {
          return { ...next, jobs: {
            ...state.jobs, [event.data.jobId]: { ...job, timedOut: job.timedOut || event.data.executionTimeout !== undefined },
          } }
        }
        const { [event.data.jobId]: _released, ...jobs } = state.jobs
        return { ...next, jobs }
      }
      default: return state
    }
  },
} satisfies ProjectionDefinition<'bashExecutionAttempts', AttemptState>

/** Configured search timeout recovery limits; only admitted user input resets their counts. */
export interface ExecutionAttemptPolicy {
  readonly maxTimeoutsPerCommand: number
  readonly maxTimeoutsPerRequest: number
}

/** Package-private admission methods backed by the registered Session projection. */
export interface ExecutionAttempts {
  /** Reject exhausted recovery or an execution whose stop remains unconfirmed. */
  check(agent: Agent | undefined, fingerprint: string, search: boolean): void
  /** Persist the admitted job identity before its asynchronous preparation completes. */
  record(session: Session | undefined, jobId: JobId, fingerprint: string, searchOnly: boolean): void
  /** Consume recovery for a foreground-only deadline with no registered job. */
  recordTimeout(session: Session | undefined, fingerprint: string): void
}

/**
 * Hash command identity without altering quoted shell syntax or storing duplicate command text.
 * @param command - command whose outer whitespace does not affect this recovery identity.
 * @param cwd - resolved launch directory.
 * @param environment - target execution environment, or local execution.
 * @returns stable command/directory/environment fingerprint.
 */
export function executionFingerprint(command: string, cwd: string, environment = 'local'): string {
  return createHash('sha256').update(JSON.stringify([environment, cwd, command.trim()])).digest('hex')
}

/**
 * Register the projection before exposing synchronous Bash admission methods.
 * @param ctx - owning plugin context with the projection registry.
 * @param policy - per-command and per-user-request timeout budgets.
 * @returns admission and recording methods; the projection handle stays private.
 */
export async function executionAttempts(ctx: Context, policy: ExecutionAttemptPolicy): Promise<ExecutionAttempts> {
  const projection = await ctx.sessionProjections.register(executionAttemptsDefinition)
  return {
    check(agent, fingerprint, search) {
      if (agent === undefined) return
      const state = projection.stateOf(agent.session)
      if (Object.values(state.jobs).some(job => job.timedOut || job.unconfirmed)) {
        throw new HarnessError('A previous Bash execution has unconfirmed resource release. Inspect its job before starting more commands.', 'BASH_STOP_UNCONFIRMED')
      }
      if (!search) return
      if ((state.timeouts[fingerprint] ?? 0) >= policy.maxTimeoutsPerCommand) {
        throw new HarnessError('This command and directory already exhausted the execution time limit. Narrow the scope, split the work, or use a different method; do not repeat the same command.', 'BASH_TIMEOUT_RETRY_LIMIT')
      }
      if (state.total >= policy.maxTimeoutsPerRequest) {
        throw new HarnessError('Search timeout recovery attempts are exhausted for this user request. Preserve partial results and report the remaining scope; new user input is required for more searches. Other commands may continue.', 'BASH_TIMEOUT_RECOVERY_LIMIT')
      }
    },
    record(session, jobId, fingerprint, searchOnly) {
      session?.append('bash/execution-registered', { jobId, fingerprint, searchOnly })
    },
    recordTimeout(session, fingerprint) {
      session?.append('bash/execution-timeout', { fingerprint })
    },
  }
}
