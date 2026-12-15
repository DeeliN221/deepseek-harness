/**
 * The directory one Session works in, as the Client knows it: the projected
 * `workingDirectory`. Pure reads without a plugin runtime dependency, so client plugins
 * inline this module instead of requesting a module-table row this package
 * does not publish.
 * @module @deepseek-ai/dsh-api-session-controller/client/directories
 */
import { relativePathUnder } from '@deepseek-ai/dsh-util-workspace-path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ISessions } from '../contract/sessions.ts'
import type { SessionListState } from './service.ts'

/** A projected string value by key, from a values object whose keys the Client compilation does not declare. */
function projectedString(values: object | undefined, key: string): string | undefined {
  if (values === undefined) return undefined
  const value: unknown = Reflect.get(values, key)
  return typeof value === 'string' ? value : undefined
}

/**
 * Select a Session's directory from a list snapshot, for `useSessions` selectors. File views, address
 * bases, and relative paths all use it; the header directory stays the original project.
 * @param state - the sessions list snapshot.
 * @param sessionId - the Session whose directory is selected.
 * @returns the projected `workingDirectory`, else the header directory, else undefined for an unknown row.
 */
export function selectSessionDirectory(state: SessionListState, sessionId: SessionId): string | undefined {
  return projectedString(state.projectionsBySession[sessionId]?.values, 'workingDirectory')
    ?? projectedString(state.byId[sessionId]?.projectionValues, 'workingDirectory')
    ?? state.byId[sessionId]?.cwd
}

/**
 * Read a Session's directory at gesture time: the connected Session's projection face first, then the list snapshot.
 * @param sessions - the sessions service.
 * @param sessionId - the Session whose directory is read.
 * @returns the directory, or undefined when unknown.
 */
export function sessionDirectory(sessions: ISessions, sessionId: SessionId): string | undefined {
  const live: unknown = sessions.binding(sessionId)?.session.projections.faceOf('workingDirectory').getSnapshot()
  return (typeof live === 'string' ? live : undefined) ?? selectSessionDirectory(sessions.list.getSnapshot(), sessionId)
}

/** Optional worktree plugins publish active checkouts and creation records independently. */
function childWorktree(list: SessionListState, id: SessionId, cwd: string | undefined): string | undefined {
  if (!cwd) return undefined
  const directory = `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/`
  let match: { path: string; branch: string } | undefined
  const consider = (value: unknown) => {
    if (!value || typeof value !== 'object' || !('path' in value) || !('branch' in value)) return
    const { path, branch } = value
    if (typeof path !== 'string' || !path || typeof branch !== 'string' || !branch) return
    const relative = relativePathUnder(path, directory)
    if (relative === undefined || relative.split('/').includes('..')) return
    if (!match || path.length > match.path.length) match = { path, branch }
  }
  // A child can inherit its parent's checkout without a creation event of its own.
  for (const source of [id, list.byId[id]?.parentId]) {
    if (source === undefined) continue
    const live = list.projectionsBySession[source]?.values
    const summary = list.byId[source]?.projectionValues
    const projected = (key: string): unknown => {
      const values = live && key in live ? live : summary
      return values && Reflect.get(values, key)
    }
    consider(projected('forgeWorktree'))
    const records = projected('worktree')
    if (Array.isArray(records)) {
      for (let index = records.length - 1; index >= 0; index--) {
        const record: unknown = records[index]
        if (record && typeof record === 'object' && 'worktree' in record) consider(record.worktree)
      }
    }
  }
  return match?.branch
}

/**
 * Read a child's model and closest recorded worktree without loading additional Sessions.
 * @param list - current Session list with live projections and saved summaries.
 * @param id - child Session opened by the row.
 * @returns available model and branch labels, omitting unknown fields.
 */
export function selectChildSessionDetails(list: SessionListState, id: SessionId): {
  childModel?: string
  worktreeBranch?: string
} {
  const selection = list.projectionsBySession[id]?.values.modelSelection ?? list.byId[id]?.projectionValues?.modelSelection
  const model = selection?.lastUsed ?? selection?.next
  const childModel = model?.displayName?.trim() || model?.model.split('/').at(-1)
  const worktreeBranch = childWorktree(list, id, selectSessionDirectory(list, id))
  return { ...(childModel ? { childModel } : {}), ...(worktreeBranch ? { worktreeBranch } : {}) }
}
