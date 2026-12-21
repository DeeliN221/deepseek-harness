/** Model-visible continuation prompt for one same-session goal round. */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { GoalView } from '@deepseek-ai/dsh-goal'

/** Night-mode context decided by the driver for the round prompt. */
export interface GoalRoundNightContext {
  /** Whether the round starts inside the declared wrap-up reserve. */
  readonly wrapUp: boolean
}

/**
 * Render the complete goal-round instruction retained in session history.
 * @param goal - exact active goal revision being admitted.
 * @param round - next positive round number.
 * @param night - present only while an open night run applies to this goal.
 * @returns a fresh one-block prompt for `Agent.followup()`.
 */
export function renderGoalRoundPrompt(
  goal: GoalView,
  round: number,
  night?: GoalRoundNightContext,
): ContentBlock[] {
  const policy = night === undefined ? undefined : goal.night
  const nightLines = policy === undefined
    ? ''
    : `Night mode: stops at ${new Date(policy.policy.deadlineAt).toISOString()}; `
      + `tokens ${policy.tokensUsed}/${policy.policy.maxTokens ?? 'unbounded'}. `
      + 'User decisions and approval-required actions are skipped automatically and recorded; '
      + 'do not wait for the user.\n'
      + (night?.wrapUp === true
        ? 'Wrap-up window: start no new work. Finish the current step and call update_goal action '
          + 'handoff with completed, unfinished, and risks before the deadline, or mark the goal complete '
          + 'if the objective is achieved. The host pauses the goal and writes a fallback handoff at the '
          + 'deadline if none is submitted.\n'
        : '')
  return [{
    type: 'text',
    text: '<goal_round>\n'
      + `Objective: ${JSON.stringify(goal.objective)}\n`
      + `Round: ${round}/${goal.maxGoalRounds}\n`
      + nightLines
      + '\n'
      + 'Continue working toward the objective in this same session. Treat the current workspace, '
      + 'tool results, and durable session state as authoritative; inspect them instead of assuming '
      + 'earlier narration is still current. Make concrete progress and verify the result. Before '
      + 'claiming completion, gather evidence that the whole objective is achieved, read the current '
      + 'goal, and mark it complete. If work remains, leave the goal active for the next round. Follow '
      + 'the configured goal-tool policy before reporting a blocker.\n'
      + '</goal_round>',
  }]
}
