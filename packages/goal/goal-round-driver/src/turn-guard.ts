/** Turn-end self-check that keeps a session moving unless work is truly finished or blocked. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Model declaration about one human request. */
export type TurnGuardStatus = 'continue' | 'done' | 'blocked'

/** Default question the host asks when a turn ends with work still in progress. */
export const DEFAULT_TURN_GUARD_QUESTION =
  '任务是否全部完成，停在这是否真是因为必须由用户做方向性决策或者高危操作批准？'
  + '如果不是，请继续自动推进，不要等待用户简单发送继续指令催促。'

/** Automatic self-check rounds admitted after a failure that cannot improve on retry. */
export const DETERMINISTIC_TURN_GUARD_ROUNDS = 1

/**
 * Failure codes whose next attempt repeats the same outcome: a missing or
 * malformed working directory, unusable credentials, and a request the model
 * or provider rejects as malformed. A retry only helps when the model can
 * change one of those from inside its own turn, so one automatic round is
 * enough; the configured allowance would spend the rest of the allowance on
 * the identical failure. Model configuration codes are not listed here: they
 * are suppressed outright, because no prompt can repair a selection.
 */
export const DETERMINISTIC_FAILURE_CODES: ReadonlySet<string> = new Set([
  // Session working directory: absent, not a directory, or no longer reachable.
  'WORKING_DIRECTORY_INVALID',
  'WORKING_DIRECTORY_NOT_FOUND',
  'WORKING_DIRECTORY_UNAVAILABLE',
  // Credentials and sign-in: identical until a human replaces or renews them.
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  // Model-parameter and schema rejections: the request itself is invalid.
  'INVALID_REQUEST',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_SCHEMA',
])

/** Whether an error code repeats identically on every attempt. */
export function isDeterministicFailure(code: string): boolean {
  return DETERMINISTIC_FAILURE_CODES.has(code)
}

/** Per-agent continuation bookkeeping for the current human request. */
export interface TurnGuardState {
  /** Automatic self-check prompts admitted since the last human message. */
  rounds: number
  /** Latest declaration for this human request. */
  status: TurnGuardStatus
  /** Whether a model step ran since the last human message or guard prompt. */
  dirty: boolean
  /** Whether a guard prompt is queued and not yet claimed. */
  pending: boolean
  /** Whether the current turn was opened by a claimed guard prompt. */
  selfCheckTurn: boolean
  /** Rounds actually available for this request, lowered by a deterministic failure. */
  retryLimit: number
}

/** Create the state for one exact agent lifecycle. */
export function createTurnGuardState(): TurnGuardState {
  return {
    rounds: 0,
    status: 'continue',
    dirty: false,
    pending: false,
    selfCheckTurn: false,
    retryLimit: Number.POSITIVE_INFINITY,
  }
}

/** Reset every guard fact for a new human request. */
export function resetTurnGuard(state: TurnGuardState): void {
  state.rounds = 0
  state.status = 'continue'
  state.dirty = false
  state.pending = false
  state.selfCheckTurn = false
  state.retryLimit = Number.POSITIVE_INFINITY
}

/** Lower this request's allowance after a failure that a retry cannot change. */
export function capDeterministicRetries(state: TurnGuardState): void {
  state.retryLimit = Math.min(state.retryLimit, DETERMINISTIC_TURN_GUARD_ROUNDS)
}

/** Allowance actually available for this request: the configured cap or the lowered one. */
export function turnGuardLimit(state: TurnGuardState, maxRounds: number): number {
  return Math.min(maxRounds, state.retryLimit)
}

/** Whether the guard must stay silent for the current human request. */
export function guardStop(state: TurnGuardState, maxRounds: number): boolean {
  return state.status === 'done' || state.status === 'blocked'
    || state.rounds >= turnGuardLimit(state, maxRounds)
}

/**
 * Render the self-check prompt injected after a turn ends with work in progress.
 * @param round - next positive auto-continue round.
 * @param maxRounds - configured round allowance for one human request.
 * @param question - operator-configured question, appended verbatim.
 * @returns a fresh one-block prompt for `Agent.followup()`.
 */
export function renderTurnGuardPrompt(round: number, maxRounds: number, question: string): ContentBlock[] {
  return [{
    type: 'text',
    text: '<turn_guard>\n'
      + `任务自检（第 ${round}/${maxRounds} 轮）：${question}\n\n`
      + '先判断：如果任务已全部完成，调用 turn_status 声明 done；如果确实需要用户做方向性决策或批准高危操作，'
      + '调用 turn_status 声明 blocked 并给出具体原因；否则继续自动推进，不要停下来等待用户催问。\n'
      + '这一轮是自检轮：声明 done 会立即结束本回合，声明之后不会再有输出机会。因此需要用户看到的说明必须'
      + '和 turn_status 写在同一条消息里，声明之后不要再输出文字。\n'
      + '</turn_guard>',
  }]
}

/**
 * Model-facing policy for the turn-end declaration.
 * @param maxRounds - configured round allowance, quoted so the model can budget.
 * @returns one prompt section body.
 */
export function renderTurnGuardGuidance(maxRounds: number): string {
  return 'Before ending a turn, call turn_status to declare the state of the current task: '
    + 'done when the whole task is complete and verified, blocked only when a user decision '
    + 'or an explicit high-risk approval is genuinely required (include the concrete reason), '
    + 'and continue when work remains. Never end a turn merely because one step finished: keep '
    + 'advancing in the same turn while work remains. If you stop early, the host asks the '
    + `self-check question again automatically, up to ${maxRounds} times per human request.`
}
