/**
 * The composer's send gesture, owned by the customizable `input.send` command.
 *
 * The editor keeps sole ownership of the keystroke: it arbitrates open menus,
 * guards IME composition, and inserts line breaks. Only the gesture that submits
 * comes from the shortcuts catalog, so rebinding the command in Settings reaches
 * the editor without a second dispatcher path that could submit twice.
 *
 * `input.send` is registered with `resolve: 'pass'`, which is what keeps the
 * window dispatcher silent: the catalog documents and stores the binding, while
 * this module reports the effective one to the keymap.
 *
 * Two matching rules exist on purpose. While the binding is the shipped default
 * (catalog row not `modified`) the historical predicate applies — either primary
 * modifier with Enter submits, which is what the composer has always done on
 * every platform. A user-modified binding is matched exactly, because that is
 * what the person chose in Settings.
 */
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'

/** The catalog's normalized key plus modifiers for one command. */
export type SendBinding = NonNullable<ShortcutCatalogEntry['binding']>

/** One effective send gesture plus whether a person changed it. */
export interface SendGesture {
  readonly binding: SendBinding
  readonly modified: boolean
}

/** Gesture reported when no shortcuts service is mounted. */
export const IMPLICIT_SEND_GESTURE: SendGesture = { binding: { code: 'Enter', modifiers: ['control'] }, modified: false }

let source: () => SendGesture | null = () => null

/**
 * Publish the effective `input.send` gesture.
 * @param next - reads the current row on every keystroke.
 * @returns disposer restoring the previously published source.
 */
export function setSendGestureSource(next: () => SendGesture | null): () => void {
  const previous = source
  source = next
  return () => { source = previous }
}

/** The send gesture in effect now. */
export function sendGesture(): SendGesture {
  return source() ?? IMPLICIT_SEND_GESTURE
}

/**
 * Whether a keydown carries the send gesture.
 * @param event - the trusted keydown the editor received.
 * @returns true when the draft should be submitted instead of edited.
 */
export function matchesSendGesture(event: KeyboardEvent): boolean {
  const gesture = sendGesture()
  if (!gesture.modified) {
    // Shipped default: either primary modifier submits, as the composer always did.
    return (event.code === 'Enter' || event.key === 'Enter') && !event.altKey && !event.shiftKey
      && (event.ctrlKey || event.metaKey) && !(event.ctrlKey && event.metaKey)
  }
  // Real keydowns carry `code`; a synthetic event that only carries `key` still matches.
  if (event.code !== gesture.binding.code && !(event.code === '' && event.key === gesture.binding.code)) return false
  const held = [
    ...event.ctrlKey ? ['control'] as const : [],
    ...event.altKey ? ['alt'] as const : [],
    ...event.shiftKey ? ['shift'] as const : [],
    ...event.metaKey ? ['meta'] as const : [],
  ]
  const wanted = gesture.binding.modifiers
  return held.length === wanted.length && held.every(modifier => wanted.includes(modifier))
}
