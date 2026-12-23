/** Direct task Sessions in catalog order with durable ledger status, attention summary, and steering input. */
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { shallowEqual } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { ProjectTaskStatus, ProjectTaskView } from '@deepseek-ai/dsh-tool-session-control/types'
import { ActivityStatusIcon } from './ActivityStatusIcon.tsx'
import type { SessionPanelActivityItemStatus } from './activities.ts'
import type { TasksSectionProps } from './slots.ts'
import css from './TasksSection.module.css'

/** Ledger statuses that still need a person's attention until dismissed. */
const ATTENTION_STATUSES: ReadonlySet<ProjectTaskStatus> = new Set([
  'ready', 'blocked', 'failed', 'interrupted', 'resumable', 'lost',
])

/** Ledger statuses whose task may be messaged from the panel to answer a question or continue work. */
const STEERABLE_STATUSES: ReadonlySet<ProjectTaskStatus> = new Set([
  'running', 'waiting', 'ready', 'blocked', 'failed',
])

/** Whether a ledger status still needs a person's attention. */
export function ledgerNeedsAttention(status: ProjectTaskStatus): boolean {
  return ATTENTION_STATUSES.has(status)
}

/** The rendered state of one task row. */
export interface TaskRowModel {
  readonly id: SessionId
  readonly title: string
  readonly label: string
  readonly detail: string | undefined
  readonly iconStatus: SessionPanelActivityItemStatus
  readonly available: boolean
  readonly archived: boolean
  readonly canSteer: boolean
  readonly attention: boolean
  readonly attentionDismissed: boolean
}

type Translate = TasksSectionProps['t']

/** Localized label of one relayed report reason. */
function reportReasonLabel(reason: string, t: Translate): string {
  switch (reason) {
    case 'completed': return t('task.report.completed')
    case 'waiting': return t('task.report.waiting')
    case 'ready': return t('task.report.ready')
    case 'dropped': return t('task.report.dropped')
    case 'blocked': return t('task.report.blocked')
    case 'error':
    case 'failed': return t('task.report.error')
    case 'aborted':
    case 'canceled': return t('task.report.canceled')
    case 'interrupted': return t('task.report.interrupted')
    case 'max-tokens': return t('task.report.maxTokens')
    default: return reason
  }
}

/** Summary of the pending interaction, when its data is available. */
function interactionDetail(pending: SessionPendingInteraction | undefined, t: Translate): string | undefined {
  if (pending === undefined) return undefined
  switch (pending.kind) {
    case 'approval': {
      const tool = 'toolName' in pending && typeof pending.toolName === 'string' ? pending.toolName : undefined
      return tool !== undefined && tool !== '' ? t('task.detail.approval', { tool }) : t('task.detail.approvalUnknown')
    }
    case 'plan-review': return t('task.detail.planReview')
    case 'question': return t('task.detail.question')
    default: return t('task.detail.pending')
  }
}

/** Build one row's displayed state from the catalog, live status, and durable ledger record. */
export function taskRowModel(input: {
  readonly id: SessionId
  readonly title: string
  readonly running: boolean | undefined
  readonly availability: 'archived' | 'pending' | 'available'
  readonly pendingInteraction: SessionPendingInteraction | undefined
  readonly completionFailed: boolean | undefined
  readonly record: ProjectTaskView | undefined
  readonly t: Translate
}): TaskRowModel {
  const { id, title, running, availability, pendingInteraction, completionFailed, record, t } = input
  const archived = availability === 'archived'
  const available = availability === 'available'
  const pendingDetail = interactionDetail(pendingInteraction, t)
  let label: string
  let iconStatus: SessionPanelActivityItemStatus
  let detail: string | undefined
  let canSteer = false
  let attention = false
  if (archived) {
    label = t('task.archived')
    iconStatus = 'inactive'
  } else if (pendingInteraction !== undefined) {
    label = t('activity.status.attention')
    iconStatus = 'attention'
    detail = pendingDetail
    attention = true
  } else if (record !== undefined) {
    if (record.question !== undefined) {
      label = t('task.status.question')
      iconStatus = 'attention'
      detail = record.question.text
      attention = true
      canSteer = true
    } else {
      switch (record.status) {
        case 'running':
          label = t('activity.status.running')
          iconStatus = 'running'
          canSteer = true
          break
        case 'waiting':
          label = t('task.status.waiting')
          iconStatus = 'waiting'
          canSteer = true
          break
        case 'ready':
          label = t('task.status.ready')
          iconStatus = 'attention'
          attention = true
          canSteer = true
          break
        case 'completed':
          label = t('activity.status.done')
          iconStatus = 'done'
          break
        case 'dropped':
          label = t('task.status.dropped')
          iconStatus = 'done'
          break
        case 'blocked':
          label = t('task.status.blocked')
          iconStatus = 'attention'
          attention = true
          canSteer = true
          break
        case 'failed':
          label = t('activity.status.failed')
          iconStatus = 'failed'
          attention = true
          canSteer = true
          break
        case 'canceled':
          label = t('activity.status.canceled')
          iconStatus = 'canceled'
          break
        case 'resumable':
          label = t('task.status.resumable')
          iconStatus = 'attention'
          attention = true
          break
        case 'interrupted':
          label = t('task.status.interrupted')
          iconStatus = 'attention'
          attention = true
          break
        case 'lost':
          label = t('task.status.lost')
          iconStatus = 'attention'
          attention = true
          break
      }
    }
    if (detail === undefined && record.lastReport !== undefined) {
      const reason = reportReasonLabel(record.lastReport.reason, t)
      detail = record.lastReport.turn > 0
        ? t('task.detail.report', { turn: record.lastReport.turn, reason })
        : t('task.detail.reportNoTurn', { reason })
    } else if (detail === undefined && record.steerCount > 0) {
      detail = t('task.detail.steerCount', { count: record.steerCount })
    }
    if (available && STEERABLE_STATUSES.has(record.status)) canSteer = true
  } else if (running ?? false) {
    label = t('activity.status.running')
    iconStatus = 'running'
    canSteer = true
  } else if (completionFailed) {
    label = t('activity.status.failed')
    iconStatus = 'failed'
  } else {
    // A read marker alone says nothing about the outcome of the task.
    label = t('task.idle')
    iconStatus = 'inactive'
  }
  return {
    id,
    title,
    label,
    detail,
    iconStatus,
    available,
    archived,
    canSteer: canSteer && available,
    attention,
    attentionDismissed: record?.attentionDismissed ?? false,
  }
}

/** Whether a task row still contributes to the attention summary. */
function countedAsAttention(record: ProjectTaskView | undefined, pending: SessionPendingInteraction | undefined): boolean {
  if (record === undefined) return false
  if (record.attentionDismissed) return false
  if (pending !== undefined) return true
  return record.question !== undefined || ledgerNeedsAttention(record.status)
}

/** One direct task row with its optional steering form. */
function TaskRow({
  id, record, useSessions, useWorkspaces, useSessionStatus, openTask, dismissOverlay, steerTask, t,
}: Pick<TasksSectionProps, 'useSessions' | 'useWorkspaces' | 'useSessionStatus' | 'openTask' | 'dismissOverlay' | 'steerTask' | 't'>
  & { readonly id: SessionId; readonly record: ProjectTaskView | undefined }): ReactNode {
  const title = useSessions(list => list.byId[id]?.title?.trim()) || t('task.untitled')
  const running = useSessions(list => list.byId[id]?.running)
  const availability = useWorkspaces((workspace) => {
    if (workspace.archivedSessionIds.includes(id)) return 'archived'
    return workspace.phase === 'ready' && workspace.state !== 'error' ? 'available' : 'pending'
  })
  const status = useSessionStatus(statuses => statuses.get(id))
  const model = taskRowModel({
    id,
    title,
    running: status?.running ?? running,
    availability,
    pendingInteraction: status?.pendingInteraction,
    completionFailed: status?.completionFailed,
    record,
    t,
  })
  const [steering, setSteering] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const formId = useId()
  const inputId = useId()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const text = draft.trim()
    if (text === '' || busy) return
    setBusy(true)
    setFailed(false)
    let ok = false
    try {
      ok = await steerTask(id, text)
    } catch {
      ok = false
    }
    setBusy(false)
    if (!ok) {
      setFailed(true)
      return
    }
    setDraft('')
    setSteering(false)
  }
  const close = (): void => {
    setSteering(false)
    setFailed(false)
  }
  const name = model.detail === undefined ? `${model.title} ${model.label}` : `${model.title} ${model.label} ${model.detail}`
  return (
    <>
      <div className={css.task} data-session-panel-row="" data-task-session-id={id} data-task-state={model.iconStatus}>
        <button type="button" data-row-part="body" data-task-session-id={id} title={model.detail === undefined ? model.title : `${model.title} · ${model.detail}`}
          aria-label={name} disabled={!model.available} onClick={() => { openTask(id); dismissOverlay() }}>
          <span data-row-part="icon" aria-hidden="true"><ActivityStatusIcon status={model.iconStatus} /></span>
          <span data-row-part="lines">
            <bdi data-row-part="content">{model.title}</bdi>
            {model.detail !== undefined && <span data-row-part="detail">{model.detail}</span>}
          </span>
          <span className={css.status}>{model.label}</span>
        </button>
        {model.canSteer && (
          <button type="button" className={css.steerToggle} data-task-steer-toggle={id}
            aria-expanded={steering} aria-controls={steering ? formId : undefined}
            aria-label={t('task.steer.openAria', { title: model.title })}
            onClick={() => { setSteering(current => !current); setFailed(false) }}>
            {t('task.steer.open')}
          </button>
        )}
      </div>
      {steering && (
        <div className={css.steerRow} data-task-steer={id}>
          <form id={formId} className={css.steerForm} onSubmit={(event) => { void submit(event) }}>
            <input id={inputId} className={css.steerInput} type="text" value={draft} autoFocus disabled={busy}
              aria-label={t('task.steer.inputAria', { title: model.title })}
              placeholder={t('task.steer.placeholder')}
              onChange={(event) => { setDraft(event.target.value) }}
              onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close() } }} />
            <button type="submit" className={css.steerSend} disabled={busy || draft.trim() === ''}>
              {busy ? t('task.steer.sending') : t('task.steer.send')}
            </button>
          </form>
          {failed && <p className={css.steerError} role="alert">{t('task.steer.failed')}</p>}
        </div>
      )}
    </>
  )
}

/**
 * List direct task Sessions with their durable status, attention summary and steering input.
 * @param props - Session identity, catalog and status hooks, ledger hook, navigation and task actions, and panel copy.
 * @returns Task rows and summary, or nothing when the catalog has no matching Sessions.
 */
export function TasksSection(props: TasksSectionProps): ReactNode {
  const {
    sessionId, useSessions, useWorkspaces, useSessionStatus, useTaskLedger, openTask, dismissOverlay, steerTask,
    dismissAttention, t,
  } = props
  const ids = useSessions(list => list.ids.filter((id) => {
    const row = list.byId[id]
    return row?.origin === 'task' && row.parentId === sessionId
  }), shallowEqual)
  const ledger = useTaskLedger(view => view.tasks)
  const statuses = useSessionStatus(statuses => statuses)
  const archived = useWorkspaces(workspace => workspace.archivedSessionIds)
  const byId = new Map(ledger.map(task => [task.sessionId, task]))
  const attentionIds = ids.filter(id => !archived.includes(id)
    && countedAsAttention(byId.get(id), statuses.get(id)?.pendingInteraction))
  const [dismissing, setDismissing] = useState(false)
  const [dismissFailed, setDismissFailed] = useState(false)
  if (ids.length === 0) return null
  const dismiss = async (): Promise<void> => {
    if (dismissing) return
    setDismissing(true)
    setDismissFailed(false)
    let ok = false
    try {
      ok = await dismissAttention(attentionIds)
    } catch {
      ok = false
    }
    setDismissing(false)
    if (!ok) setDismissFailed(true)
  }
  return (
    <div data-task-list="">
      {attentionIds.length > 0 && (
        <div className={css.attention} data-task-attention-summary="">
          <span className={css.attentionText}>{t('task.attention.summary', { count: attentionIds.length })}</span>
          <button type="button" className={css.attentionDismiss} disabled={dismissing} onClick={() => { void dismiss() }}>
            {dismissing ? t('task.attention.dismissing') : t('task.attention.dismiss')}
          </button>
          {dismissFailed && <span className={css.attentionError} role="alert">{t('task.attention.dismissFailed')}</span>}
        </div>
      )}
      {ids.map(id => (
        <TaskRow key={id} id={id} record={byId.get(id)} useSessions={useSessions} useWorkspaces={useWorkspaces}
          useSessionStatus={useSessionStatus} openTask={openTask} dismissOverlay={dismissOverlay} steerTask={steerTask} t={t} />
      ))}
    </div>
  )
}
