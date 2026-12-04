import type { AssistantBlock } from '@deepseek-ai/dsh-client-ui-conversation/client'

/**
 * Model output that declines any user-facing reply for this Turn. The
 * goal-round driver's self-check prompt asks the model to declare
 * `turn_status` instead (a silent self-check is normally a `turn_status(done)`
 * step with no text), so the product does not send this sentinel today; Chat
 * still treats it as no reply so a model that answers it directly leaves no
 * bubble behind.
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
    if (block.kind === 'text') return isReplyText(block.text)
    return true
  })
}

/**
 * Test whether one Assistant message is only the silent-turn sentinel. Such a
 * self-check reply carries no user-facing content: blank text, reasoning, and
 * Tool protocol material around the sentinel do not make the row visible, but
 * any non-text artifact or prose does.
 * @param blocks - Assistant content blocks.
 * @returns whether the message is a sentinel-only reply.
 */
export function isSilentReply(blocks: readonly AssistantBlock[]): boolean {
  let sentinel = false
  for (const block of blocks) {
    if (block.kind === 'reasoning' || block.kind === 'tool-call') continue
    if (block.kind !== 'text') return false
    const trimmed = block.text.trim()
    if (trimmed === SILENT_REPLY_SENTINEL) sentinel = true
    else if (trimmed !== '') return false
  }
  return sentinel
}
