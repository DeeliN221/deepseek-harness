import type { AssistantBlock } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Model output that declines any user-facing reply for this Turn. The
 * goal-round driver's self-check prompt asks the model to answer exactly this
 * sentinel when the turn needs no correction; Chat hides the whole row so a
 * silent self-check leaves no bubble behind.
 */
export const SILENT_REPLY_SENTINEL = 'NO_REPLY'

/**
 * Test whether one Assistant text block carries a user-facing reply.
 * Blank text and the silent-turn sentinel are not replies.
 * @param text - text block content.
 * @returns whether the text is user-facing prose.
 */
export function isReplyText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed !== '' && trimmed !== SILENT_REPLY_SENTINEL
}

/**
 * Test whether Assistant blocks contain a user-facing reply rather than only
 * reasoning, Tool-call protocol material, blank text, or the silent sentinel.
 * @param blocks - Assistant content blocks.
 * @returns whether the blocks contain visible reply content.
 */
export function hasAssistantReplyContent(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some((block) => {
    if (block.kind === 'reasoning' || block.kind === 'tool-call') return false
    if (block.kind === 'text') return block.text.trim() !== ''
    return true
  })
}

/**
 * Test whether Assistant blocks contain a user-facing reply that Chat should
 * render. Unlike `hasAssistantReplyContent`, a `NO_REPLY` sentinel or blank
 * text does not count, so a silent self-check row stays out of the transcript.
 * @param blocks - Assistant content blocks.
 * @returns whether the blocks contain a rendered reply.
 */
export function hasVisibleAssistantReply(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some((block) => {
    if (block.kind === 'reasoning' || block.kind === 'tool-call') return false
    if (block.kind === 'text') return isReplyText(block.text)
    return true
  })
}
