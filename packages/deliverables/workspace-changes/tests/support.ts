/** Shared fixtures: temporary git repositories, logged turns, and event readers. */
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { type ToolCallId, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type { WorkspaceChangesSummary } from '../src/types.ts'

let callNumber = 0

/** Run git synchronously inside a fixture repository. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** A temporary directory removed by the returned cleanup. */
export async function scratchDir(prefix: string, cleanups: Array<() => Promise<unknown>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Open a turn with its first step. */
export function startTurn(session: Session, turn: number): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
}

/** One logged tool call whose result has not been appended yet. */
export interface PendingToolCall {
  callId: ToolCallId
  /** Sequence of the `tool/call` event, which the result cites. */
  seq: SessionSeq
}

/**
 * Log the assistant tool-call message and the `tool/call` event around a call
 * whose effect runs before {@link endToolCall}. The recorder starts its
 * pre-change snapshot from this event.
 */
export function beginToolCall(session: Session, turn: number, name: string, args: unknown): PendingToolCall {
  const callId = brandString<ToolCallId>(`call-${++callNumber}`)
  const serialized = JSON.stringify(args)
  session.append('assistant/message', {
    stream: [], turn, step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name, arguments: serialized }],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
  }, { surfaceOp: 'append' })
  const source = session.append('tool/call', { turn, step: 1, callId, name, arguments: serialized })
  return { callId, seq: source.seq }
}

/** Log the `tool/result` matching a started call with an optional result `meta`. */
export function endToolCall(session: Session, turn: number, call: PendingToolCall, result: { meta?: unknown; isError?: boolean } = {}) {
  return session.append('tool/result', {
    turn, step: 1,
    message: createToolResultMessage({ callId: call.callId, content: [{ type: 'text', text: 'ok' }], isError: result.isError ?? false }),
    ...result.meta === undefined ? {} : { meta: result.meta as never },
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
}

/** Log one settled tool call whose effect happened before it was logged. */
export function toolCall(session: Session, turn: number, name: string, args: unknown, result: { meta?: unknown; isError?: boolean } = {}) {
  return endToolCall(session, turn, beginToolCall(session, turn, name, args), result)
}

/**
 * Run one tool call's effect between its `tool/call` and `tool/result` events,
 * after the recorder has taken its pre-change snapshot and before its
 * post-change snapshot is taken.
 */
export async function runTool(
  ctx: Context, session: Session, turn: number, name: string, args: unknown, apply: () => Promise<void> | void,
  result: { meta?: unknown; isError?: boolean } = {},
): Promise<void> {
  const call = beginToolCall(session, turn, name, args)
  await settle(ctx, session)
  try {
    await apply()
  } finally {
    endToolCall(session, turn, call, result)
  }
  await settle(ctx, session)
}

/**
 * Run one shell-style tool call's effect: changes applied inside the callback
 * bracket the call's snapshots, so the turn attributes them to its own tool.
 */
export async function shell(ctx: Context, session: Session, turn: number, apply: () => Promise<void> | void, name = 'bash', args: unknown = { command: 'x' }): Promise<void> {
  await runTool(ctx, session, turn, name, args, apply)
}

/**
 * Apply one fixture file-tool mutation with its call/result events and its
 * filesystem intent and observation around the effect.
 */
export async function mutate(
  ctx: Context, session: Session, turn: number, name: string, args: unknown, path: string, apply: () => Promise<void>,
  result: { meta?: unknown; isError?: boolean } = {},
) {
  const call = beginToolCall(session, turn, name, args)
  const actor = { agent: { session }, name, arguments: args, callId: call.callId }
  await ctx.waterfall('tools/pre-execute', actor as never, () => Promise.resolve(undefined as never))
  const target = await ctx.fs.resolve(path, session.header.cwd === undefined ? {} : { cwd: session.header.cwd })
  const event = name === 'edit' ? 'fs/edit-intent' : 'fs/write-intent'
  await ctx.waterfall(event, target, actor, () => undefined)
  try {
    await apply()
  } finally {
    const info = await ctx.fs.stat(target).catch(() => undefined)
    ctx.emit('fs/observed', target, info === undefined ? { kind: 'absent' } : { kind: 'present', version: info.version }, actor)
  }
  return endToolCall(session, turn, call, result)
}

/** Close the step and the turn. */
export function endTurn(session: Session, turn: number, reason: 'completed' | 'blocked' = 'completed'): void {
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: reason } })
}

/** Wait for the plugin's queued git work through the same waterfall tool execution uses. */
export async function settle(ctx: Context, session: Session): Promise<void> {
  await ctx.waterfall('tools/pre-execute', { agent: { session } } as never, () => Promise.resolve(undefined as never))
}

/** The summaries the Host still serves for one session's `workspace/changes` events, in log order. */
export function changes(ctx: Context, session: Session): WorkspaceChangesSummary[] {
  return session.snapshotEvents()
    .filter(event => event.type === 'workspace/changes')
    .map(event => ctx.workspaceChanges.summary(session.id, event.seq))
    .filter(summary => summary !== undefined)
}
