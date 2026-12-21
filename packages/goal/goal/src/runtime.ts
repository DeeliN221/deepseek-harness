/** Runtime constructors and protocol constants for the goal domain. */

import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { GoalId as GoalIdType, NightRunId as NightRunIdType } from './types.ts'
import type { GoalErrorCode } from './domain.ts'

/** Version of the goal change embedded in a round-zero message source. */
export const GOAL_CHANGE_VERSION = 1

/**
 * Brand a string as a goal id.
 * @param id - raw goal identifier.
 * @returns the same string with the compile-time brand.
 */
export function GoalId(id: string): GoalIdType {
  return id as GoalIdType
}

/** Error returned by the goal domain boundary. */
export class GoalError extends HarnessError {
  /**
   * @param message - human-readable rejection reason.
   * @param code - stable machine-routable classification.
   */
  constructor(message: string, code: GoalErrorCode) {
    super(message, code)
    this.name = 'GoalError'
  }
}

/** Version of durable night-mode records carried by `goal/night`. */
export const GOAL_NIGHT_VERSION = 1

/**
 * Brand a string as a night-run id.
 * @param id - raw night-run identifier.
 * @returns the same string with the compile-time brand.
 */
export function NightRunId(id: string): NightRunIdType {
  return id as NightRunIdType
}
