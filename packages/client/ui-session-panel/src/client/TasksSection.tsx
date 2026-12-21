/** Direct task Sessions in catalog order, regardless of Workspace or sidebar visibility. */
import type { ReactNode } from 'react'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ActivityStatusIcon } from './ActivityStatusIcon.tsx'
import type { TasksSectionProps } from './slots.ts'
import css from './TasksSection.module.css'

type TaskRowProps = Pick<TasksSectionProps, 'useSessions' | 'useWorkspaces' | 'useSessionStatus' | 'openTask' | 'dismissOverlay' | 't'>
  & { readonly id: SessionId }

function TaskRow({ id, useSessions, useWorkspaces, useSessionStatus, openTask, dismissOverlay, t }: TaskRowProps): ReactNode {
  const title = useSessions(list => list.byId[id]?.title?.trim()) || t('task.untitled')
  const running = useSessions(list => list.byId[id]?.running)
  const availability = useWorkspaces((workspace) => {
    if (workspace.archivedSessionIds.includes(id)) return 'archived'
    return workspace.phase === 'ready' && workspace.state !== 'error' ? 'available' : 'pending'
  })
  const status = useSessionStatus((statuses) => {
    const current = statuses.get(id)
    if (current?.pendingInteraction !== undefined) return 'attention'
    if (current?.running ?? running) return 'running'
    // A read marker alone says nothing about the outcome of the task.
    return current?.completionFailed ? 'failed' : 'inactive'
  })
  const label = availability === 'archived' ? t('task.archived')
    : status === 'inactive' ? t('task.idle') : t(`activity.status.${status}`)
  return (
    <div className={css.task} data-session-panel-row="">
      <button type="button" data-row-part="body" data-task-session-id={id} title={title} aria-label={`${title} ${label}`}
        disabled={availability !== 'available'} onClick={() => { openTask(id); dismissOverlay() }}>
        <span data-row-part="icon" aria-hidden="true"><ActivityStatusIcon status={status} /></span>
        <bdi data-row-part="content">{title}</bdi>
        <span className={css.status}>{label}</span>
      </button>
    </div>
  )
}

/**
 * List only task Sessions created directly by the current Session.
 * @param props - Session identity, catalog and status hooks, navigation actions and panel copy.
 * @returns Task rows or nothing when the catalog has no matching Sessions.
 */
export function TasksSection(props: TasksSectionProps): ReactNode {
  const { sessionId, useSessions, useWorkspaces, useSessionStatus, openTask, dismissOverlay, t } = props
  const ids = useSessions(list => list.ids.filter((id) => {
    const row = list.byId[id]
    return row?.origin === 'task' && row.parentId === sessionId
  }), shallowEqual)
  if (ids.length === 0) return null
  return ids.map(id => (
    <TaskRow key={id} id={id} useSessions={useSessions} useWorkspaces={useWorkspaces} useSessionStatus={useSessionStatus}
      openTask={openTask} dismissOverlay={dismissOverlay} t={t} />
  ))
}
