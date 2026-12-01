/** Chat-only row visibility; durable events and trajectory inspection remain intact. */
import type { ChatNode } from './chat-nodes.ts'

/** Chat renderer kinds that form a Turn's footer chrome rather than its content. */
const TURN_FOOTER_KINDS: ReadonlySet<string> = new Set(['turn-tail', 'turn-process'])

/**
 * Exclude system prompts, permission commands, and normal Team toggle receipts.
 * Failed Team toggles remain visible.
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
    && node.kind !== 'system-prompt'
}

/**
 * Test whether a visible Chat Node is Turn footer chrome (closing actions or
 * the completed-Turn process control) instead of user-facing Turn content.
 * @param node - projected Chat node.
 * @returns whether the node only decorates its Turn.
 */
export function isTurnFooterNode(node: ChatNode): boolean {
  return TURN_FOOTER_KINDS.has(node.kind)
}

/**
 * Test whether a Turn has any visible Chat content besides its footer chrome.
 * A silent self-check Turn keeps only hidden rows and footer Nodes, so its
 * footer must not claim the Turn finished any visible work.
 * @param nodes - the Turn's materialized Chat Nodes, hidden ones included.
 * @returns whether any visible non-footer Node belongs to the Turn.
 */
export function turnHasVisibleContent(nodes: Iterable<ChatNode>): boolean {
  for (const node of nodes) {
    if (isVisibleChatNode(node) && !isTurnFooterNode(node)) return true
  }
  return false
}
