/** Browser-safe wire vocabulary of the `projectTasks` Remote namespace. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Where one dispatched project task stands in its durable lifecycle. */
export type ProjectTaskStatus =
  /** Accepted and believed to be executing a turn. */
  | 'running'
  /** The worker is idle between turns and waits for a new instruction or event. */
  | 'waiting'
  /** The worker reported a reviewed result that waits for a person's review. */
  | 'ready'
  /** A Host restart found the task idle; it can continue when instructed. */
  | 'resumable'
  /** The task Session is missing or cannot be resumed. */
  | 'interrupted'
  /** The task's latest turn completed without an explicit final report. */
  | 'completed'
  /** The worker reported that nothing needs a person's action. */
  | 'dropped'
  /** The task's latest turn reported a blockage. */
  | 'blocked'
  /** The task's latest turn failed. */
  | 'failed'
  /** The task's latest turn was canceled. */
  | 'canceled'
  /** The task was believed to run, but its live Agent is gone. */
  | 'lost'

/** Structured state a worker reports about its current task. */
export type ProjectTaskWorkerReportState =
  | 'progress'
  | 'waiting'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'dropped'

/** Durable last structured report from the task Session itself. */
export interface ProjectTaskWorkerReport {
  readonly state: ProjectTaskWorkerReportState
  readonly summary: string
  /** Epoch milliseconds when the report was recorded. */
  readonly at: number
  /** Task Session turn in which the report was made; `0` before the first turn. */
  readonly turn: number
}

/** Open question from the task Session that needs a person's answer. */
export interface ProjectTaskQuestion {
  readonly text: string
  /** Epoch milliseconds when the question was recorded. */
  readonly at: number
}

/** One report relayed to the calling Session. */
export interface ProjectTaskReport {
  /** Identity of the relay message appended to the calling Session. */
  readonly messageId: string
  /** Turn of the task Session whose end produced the report; `0` when the task ended before starting. */
  readonly turn: number
  /** Turn-end reason or structured report state relayed in the report. */
  readonly reason: string
}

/** Durable state of one dispatched project task, readable by the Session panel. */
export interface ProjectTaskView {
  /** Task Session identity, the ledger key. */
  readonly sessionId: SessionId
  /** Calling Session the task reports to. */
  readonly parentSessionId: SessionId
  /** Dispatch title at creation time. */
  readonly title: string
  /** Workspace directory the task was dispatched in. */
  readonly cwd: string
  /** Current durable lifecycle state. */
  readonly status: ProjectTaskStatus
  /** Last report relayed to the calling Session, when one was relayed. */
  readonly lastReport?: ProjectTaskReport | undefined
  /** Last structured report made by the task worker through `project_task_report`. */
  readonly workerReport?: ProjectTaskWorkerReport | undefined
  /** Open question from the task worker that needs a person's answer. */
  readonly question?: ProjectTaskQuestion | undefined
  /** Whether the reader dismissed this task's attention need. */
  readonly attentionDismissed: boolean
  /** Number of user messages observed in the task Session after dispatch. */
  readonly steerCount: number
  /** Epoch milliseconds of the latest durable change. */
  readonly updatedAt: number
}

/** Complete project task ledger view streamed to Clients. */
export interface ProjectTaskLedgerView {
  readonly tasks: readonly ProjectTaskView[]
}

/** Request to dismiss the attention need of the named tasks. */
export interface ProjectTaskDismissRequest {
  readonly sessionIds: readonly SessionId[]
}
