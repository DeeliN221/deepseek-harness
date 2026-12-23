/** Durable Host-wide ledger of project tasks started by `dispatch_project`. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { ProjectTaskStatus } from './types.ts'

/** Statuses the ledger can store; mirrors the browser-safe union. */
export const projectTaskStatuses = [
  'running', 'waiting', 'ready', 'resumable', 'interrupted', 'completed', 'dropped', 'blocked', 'failed', 'canceled', 'lost',
] as const satisfies readonly ProjectTaskStatus[]

const statusSchema = z.enum(projectTaskStatuses)

const reportSchema = z.object({
  messageId: z.string().min(1),
  turn: z.number().int().nonnegative(),
  reason: z.string().min(1),
}).strict()

const workerReportSchema = z.object({
  state: z.enum(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']),
  summary: z.string().min(1).max(4000),
  at: z.number(),
  turn: z.number().int().nonnegative(),
}).strict()

const questionSchema = z.object({
  text: z.string().min(1).max(1000),
  at: z.number(),
}).strict()

/** Stored fields of one task; the child Session identity is the table key. */
export const projectTaskRecordSchema = z.object({
  parentSessionId: z.string().min(1),
  cwd: z.string().min(1),
  title: z.string().min(1),
  dispatchMessageId: z.string().min(1),
  status: statusSchema,
  lastReport: reportSchema.optional(),
  workerReport: workerReportSchema.optional(),
  question: questionSchema.optional(),
  attentionDismissed: z.boolean(),
  steerCount: z.number().int().nonnegative(),
  updatedAt: z.number(),
}).strict()

/** One stored task record without its key. */
export type ProjectTaskRecord = z.infer<typeof projectTaskRecordSchema>

/** Durable task ledger opened through `ctx.storageDomain`. */
export const projectTaskDomain = defineDomain({
  name: 'project_tasks',
  version: 2,
  compatibleVersions: [1],
  tables: {
    tasks: domainTable<SessionId, ProjectTaskRecord>(projectTaskRecordSchema),
  },
})
