/**
 * Decide which part of a Composer draft a Session-replacing model switch would
 * discard, and predict which selections replace the Session at all.
 *
 * A cross-engine switch opens a different Session. Text alone survives that: the
 * draft is persisted per Session (`dsh.conversation.<sessionId>`) and the source
 * Session keeps its Composer, so the text stays exactly where the user typed it
 * and reopening that Session returns to it. Runtime attachments do not survive —
 * they are identities bound to the source upload/session owner, and the persisted
 * draft snapshot does not carry them, so this plugin cannot re-bind them to the
 * new Session. A switch that would strand them is refused before the Host creates
 * anything, and the source Session keeps its draft and attachments.
 */
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import { isEngineGroup } from './model-groups.ts'

/** The parts of the Composer input state this guard reads. */
export interface DraftSwitchState {
  readonly draft?: unknown
  readonly attachmentIds?: unknown
}

/**
 * Whether a switch would strand runtime attachments.
 * @param state - the source Composer's input-state snapshot, of unknown shape.
 * @returns true when attachment identities are present.
 */
export function attachmentBlocksSwitch(state: unknown): boolean {
  if (typeof state !== 'object' || state === null) return false
  for (const key of ['attachmentIds', 'attachments', 'images'] as const) {
    const value = (state as Record<string, unknown>)[key]
    if (Array.isArray(value) && value.length > 0) return true
  }
  return false
}

/**
 * Whether one selection replaces the Session instead of switching it in place.
 *
 * An External Agent engine owns a freshly created Session whenever the target
 * engine differs from the one the Session is bound to, and returning from an
 * engine to a native model creates one the same way; every other switch stays
 * inside the Session. The Host remains the authority — this prediction only
 * gates the pre-flight draft refusal, and the settle path still honours a
 * replacement the Host reports without one.
 * @param selection - the selection about to be submitted.
 * @param current - the Session's current selection, or null while unresolved.
 * @returns true when the Host is expected to answer with a new Session id.
 */
export function replacesSession(
  selection: Pick<ModelSelection, 'provider' | 'execution'>,
  current: ModelSelection | null,
): boolean {
  if (selection.execution === 'acp' || isEngineGroup(selection.provider)) {
    // One engine keeps its model switches in place; joining a different engine
    // (or one this Session is not bound to) opens its own Session.
    return current === null || current.provider !== selection.provider || !isEngineGroup(current.provider)
  }
  // A native target only leaves the Session when the Session runs an engine now.
  return current !== null && (current.execution === 'acp' || isEngineGroup(current.provider))
}
