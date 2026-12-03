import type { FoldedReplies } from '../../chat-settings.ts'
import type { ChatNode } from './chat-nodes.ts'

/** Current process range and finalized answer boundary derived from one Turn. */
export interface TurnProcessSpec {
  readonly turn: number
  /** Stable control-node anchor source, including currently ineligible evidence. */
  readonly controlAnchorSeq: number
  readonly processStartSeq: number
  readonly answerAnchorSeq: number | null
  readonly answerStep: number | null
  readonly inlineReasoning: boolean
  /** Reply-bearing durable Assistant messages before the final answer. */
  readonly messageCount: number
  /** Durable non-subagent Tool calls recorded by this Turn. */
  readonly toolCallCount: number
  /** Tool calls whose configured name identifies a subagent delegation. */
  readonly subagentCount: number
  /** Present when settled Assistant output originates from an OpenAI-format provider. */
  readonly openaiFormat?: true
  /** Provider folding hint; the selected reply-visibility policy takes precedence. */
  readonly foldIntermediateReplies?: true
}

/**
 * Compare immutable Turn-process specifications by their published fields.
 * @param left - previous specification.
 * @param right - next specification.
 * @returns whether both values describe the same process presentation.
 */
export function sameTurnProcessSpec(left: TurnProcessSpec, right: TurnProcessSpec): boolean {
  return left.turn === right.turn
    && left.controlAnchorSeq === right.controlAnchorSeq
    && left.processStartSeq === right.processStartSeq
    && left.answerAnchorSeq === right.answerAnchorSeq
    && left.answerStep === right.answerStep
    && left.inlineReasoning === right.inlineReasoning
    && left.messageCount === right.messageCount
    && left.toolCallCount === right.toolCallCount
    && left.subagentCount === right.subagentCount
    && left.openaiFormat === right.openaiFormat
    && left.foldIntermediateReplies === right.foldIntermediateReplies
}

/**
 * Whether the selected policy keeps every Assistant reply outside whole-Turn folding.
 * @param foldedReplies - user-selected reply visibility policy, independent of provider hints.
 * @returns whether intermediate replies remain visible outside the process fold.
 */
export function keepsAllReplies(foldedReplies: FoldedReplies): boolean {
  return foldedReplies === 'all'
}

/**
 * Recognize the shipped subagent delegation name and its configured variants.
 * Control tools use distinct names such as `send_message` and `list_agents`.
 * @param name - durable Tool-call name.
 * @returns whether the call creates or forks a subagent.
 */
export function isSubagentDelegationTool(name: string): boolean {
  return name === 'subagent' || name.startsWith('subagent_')
}

/** Turn end reasons whose process the reader must be able to inspect as soon as they happen. */
const STOPPED_REASONS: ReadonlySet<string> = new Set(['aborted', 'interrupted', 'error'])

/**
 * Whether a Turn end reason stopped or failed the Turn.
 * @param reason - durable Turn end reason kind.
 * @returns whether the Turn ended without completing.
 */
export function isStoppedReason(reason: string | undefined): boolean {
  return reason !== undefined && STOPPED_REASONS.has(reason)
}

/**
 * Whether the Turn's own evidence makes folding it meaningless: it never finished, or it has no
 * reliable final-answer boundary. A stop or failure is not part of this: such a Turn folds once it
 * is history, and its rows stay reachable through the Turn control.
 * @param node - Node carrying the owning Turn.
 * @returns whether the Turn process cannot be folded at all.
 */
export function turnProcessLockedOpen(node: ChatNode | undefined): boolean {
  const location = node?.location
  if (location?.kind !== 'turn' && location?.kind !== 'step') return false
  if (location.turn.status === 'open') return true
  if (isStoppedReason(location.turn.end?.data.reason.kind)) return false
  const spec = location.turn.data.get('turn-process')
  return spec?.openaiFormat === true && spec.answerAnchorSeq === null
}

/**
 * Keep live, stopped, failed, and unbounded OpenAI-format Turns open.
 * @param node - Node carrying the owning Turn.
 * @returns whether whole-Turn collapse is unavailable.
 */
export function turnProcessAlwaysOpen(node: ChatNode | undefined): boolean {
  const location = node?.location
  if (location?.kind !== 'turn' && location?.kind !== 'step') return false
  return turnProcessLockedOpen(node) || isStoppedReason(location.turn.end?.data.reason.kind)
}
