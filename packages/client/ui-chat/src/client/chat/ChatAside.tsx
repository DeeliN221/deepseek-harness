/** The Chat View's aside layer: one Session-level occupant beside the transcript, which the layer's stylesheet tells the end gutter. */
import { memo } from 'react'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ChatAsideOwnerProps } from '../contract/slots.ts'
import css from './ChatView.module.css'

/**
 * Render the aside independently of streaming transcript rows.
 * @param props - the Chat View's slot renderer and file actions.
 * @returns the zero-height aside layer.
 */
export const ChatAside = memo(function ChatAside({ renderSlot, turnFiles }: ChatAsideOwnerProps & Pick<PropsRenderSlots<'conversation.chat.aside'>, 'renderSlot'>) {
  return <div className={css.asideSlot} data-chat-aside="">{renderSlot('conversation.chat.aside', { turnFiles })}</div>
})
