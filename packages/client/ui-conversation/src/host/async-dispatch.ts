/** Read-only projection for Sessions that contain dispatch events. */
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '../dispatch-types.ts'
import { z } from 'zod'

const stateSchema = z.object({ selected: z.boolean(), active: z.boolean() })
type DispatchState = z.infer<typeof stateSchema>
const choiceSchema = z.object({ enabled: z.boolean() })
const SELECTED = 'conversation/async-dispatch-selected'
const ADMITTED = 'conversation/async-dispatch-admitted'

/** Preserve the historical wire value and checkpoint format without applying a dispatch policy. */
export const dispatchProjection = {
  key: 'asyncDispatch', stateVersion: 1, stateSchema,
  init: (): DispatchState => ({ selected: false, active: false }),
  apply: (state, event) => {
    if (event.type !== SELECTED && event.type !== ADMITTED) return state
    const choice = choiceSchema.parse(event.data)
    return event.type === SELECTED ? { ...state, selected: choice.enabled } : { ...state, active: choice.enabled }
  },
  wire: { viewSchema: z.boolean(), view: (state: DispatchState) => state.selected },
} satisfies ProjectionDefinition<'asyncDispatch', DispatchState>
