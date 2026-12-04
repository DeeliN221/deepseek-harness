/** Chat-only row visibility; durable events and trajectory inspection remain intact. */
import type { ChatNode } from './chat-nodes.ts'

/** Chat renderer kinds that form a Turn's footer chrome rather than its content. */
const TURN_FOOTER_KINDS: ReadonlySet<string> = new Set(['turn-tail', 'turn-process'])

/**
 * Exclude complete system prompts, permission commands, and normal Team toggle receipts.
 * Section-attributed in-history system prompt updates and failed Team toggles remain visible.
 * @param node - projected Chat node.
 * @returns whether the node contributes a visible Chat row.
 */
export function isVisibleChatNode(node: ChatNode): boolean {
  if (node.kind === 'command') {
    if (node.data.name === 'permission') return false
    if (node.data.name === 'team' && node.data.outcome?.kind !== 'error') {
      const selection = node.data.args?.trim()
      if (selection === 'on' || selection === 'off') return false
    }
  }
  return node.visibility === 'visible'
    && (node.kind !== 'system-prompt' || node.data.message !== undefined)
}

/**
 * Test whether a Chat renderer kind is Turn footer chrome rather than
 * user-facing Turn content.
 * @param kind - projected Chat node kind.
 * @returns whether the kind only decorates its Turn.
 */
export function isTurnFooterKind(kind: string): boolean {
  return TURN_FOOTER_KINDS.has(kind)
}

/**
 * Test whether a visible Chat Node is Turn footer chrome (closing actions or
 * the completed-Turn process control) instead of user-facing Turn content.
 * @param node - projected Chat node.
 * @returns whether the node only decorates its Turn.
 */
export function isTurnFooterNode(node: ChatNode): boolean {
  return isTurnFooterKind(node.kind)
}
