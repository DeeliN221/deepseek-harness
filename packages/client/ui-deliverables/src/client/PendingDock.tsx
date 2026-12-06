/** The Session's accumulated file-level changes, docked above the composer as a collapsible icon tree. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconDeliverDocRegular, IconFolderCloseRegular, IconFolderOpenRegular, IconRefreshOutlineRegular, RiskConfirmation,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspacePendingFile } from '@deepseek-ai/dsh-workspace-changes/types'
import { pendingChangesUrl, type PendingRestoreOutcome } from '../changes.ts'
import type { PendingState, PendingStore } from './pending-store.ts'
import type { NS } from './locales.ts'
import css from './PendingDock.module.css'

/** The pending list's observable, and the reads and file-level writes the dock performs. */
export interface PendingDockInjected {
  hooks: { pending: ObservableSnapshot<ReturnType<PendingStore['state']['getSnapshot']>> }
  /** Read the Session's accumulated list again. */
  loadPending: (sessionId: SessionId) => Promise<void>
  /** Accept named files, or every pending file when `paths` is omitted. */
  acceptPending: (sessionId: SessionId, paths?: readonly string[]) => Promise<number>
  /** Restore pending files, or every pending file when `indexes` is omitted. */
  revertPending: (sessionId: SessionId, indexes?: readonly number[]) => Promise<PendingRestoreOutcome>
  /** Undo the last restore, putting back the content it replaced. */
  undoPending: (sessionId: SessionId) => Promise<PendingRestoreOutcome>
  /** Mark every recorded turn reviewed. */
  acknowledgePending: (sessionId: SessionId) => Promise<boolean>
}

/** The accumulated review's own props: the Session, its injected pending face, and the copy. */
export type PendingDockProps = { sessionId: SessionId }
  & InjectFace<PendingDockInjected>
  & PropsLocale<typeof NS>

/** One directory of the tree, with the files it holds below it. */
interface TreeNode {
  /** Directory name, or the file name for a leaf. */
  name: string
  /** Display path of the directory or file. */
  path: string
  children: TreeNode[]
  /** File leaf when set; directories leave it undefined. */
  file?: WorkspacePendingFile
  /** Number of files below a directory. */
  count: number
}

/** A revert waiting on the reader's confirmation: the selected indexes, or every pending file when omitted. */
interface RevertRequest {
  indexes?: readonly number[]
}

/** What one restore or undo did, kept beside the mode that produced it so the copy can name the action. */
interface RestoreFeedback {
  mode: 'revert' | 'undo'
  outcome: PendingRestoreOutcome
}

/** Build the directory tree the flat display paths describe. */
function buildTree(files: readonly WorkspacePendingFile[]): TreeNode[] {
  const roots: TreeNode[] = []
  const directories = new Map<string, TreeNode>()
  for (const file of files) {
    const segments = file.display.split('/')
    let siblings = roots
    let prefix = ''
    for (const segment of segments.slice(0, -1)) {
      prefix = prefix === '' ? segment : `${prefix}/${segment}`
      let node = directories.get(prefix)
      if (node === undefined) {
        node = { name: segment, path: prefix, children: [], count: 0 }
        directories.set(prefix, node)
        siblings.push(node)
      }
      node.count += 1
      siblings = node.children
    }
    siblings.push({ name: segments.at(-1) ?? file.display, path: file.display, children: [], count: 0, file })
  }
  return roots
}

/** The status letter and its class for one file-level change. */
function statusLetter(file: WorkspacePendingFile): { letter: string; className: string } {
  switch (file.status) {
    case 'added': return { letter: 'A', className: css.added ?? '' }
    case 'deleted': return { letter: 'D', className: css.deleted ?? '' }
    case 'moved': return { letter: 'R', className: css.moved ?? '' }
    case 'modified': return { letter: 'M', className: css.modified ?? '' }
  }
}

/**
 * Render the accumulated review: a collapsed bar that expands into the file tree, where a file or a
 * whole directory is selected before accepting or reverting it. Reverting writes file contents back,
 * so it asks once with the file count; the outcome names what was written, kept, and skipped, and a
 * Host that keeps an undo offers it beside the outcome.
 * @param props - the Session, the pending observable, its actions, and the localized copy.
 * @returns the dock entry, or null while nothing is pending and no undo is offered.
 */
export function PendingTab(props: PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<PendingDockInjected> & PropsLocale<typeof NS>) {
  return <PendingDock {...props} />
}

/**
 * The sidebar body: the same review, filling the pane instead of a dock.
 * @param props - the tab's standard props plus the injected pending face and copy.
 * @returns the review.
 */
export function PendingDock(props: PendingDockProps) {
  const { sessionId, t } = props
  const url = pendingChangesUrl(sessionId)
  const state: PendingState | undefined = props.usePending(snapshot => snapshot[url])
  const [open, setOpen] = useState(true)
  const [collapsed, setCollapsed] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const [confirmation, setConfirmation] = useState<RevertRequest | undefined>(undefined)
  const [acknowledged, setAcknowledged] = useState(false)
  const [feedback, setFeedback] = useState<RestoreFeedback | undefined>(undefined)
  const [feedbackFiles, setFeedbackFiles] = useState(false)
  const loadPending = props.loadPending
  useEffect(() => { void loadPending(sessionId) }, [sessionId, loadPending])

  const listed = state === undefined || state === 'loading' || state === 'missing' ? undefined : state
  const files = listed?.files ?? []
  const undo = listed?.undo
  const tree = useMemo(() => buildTree(files), [files])

  const run = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
    setBusy(true)
    try {
      const result = await action()
      setSelected([])
      await loadPending(sessionId)
      return result
    } finally {
      setBusy(false)
    }
  }, [loadPending, sessionId])

  /** Ask once before a revert writes file contents back; nothing is written until the reader confirms. */
  const askRevert = useCallback((indexes?: readonly number[]): void => {
    setAcknowledged(false)
    setConfirmation(indexes === undefined ? {} : { indexes })
  }, [])
  const dismissConfirmation = useCallback((): void => {
    setAcknowledged(false)
    setConfirmation(undefined)
  }, [])
  const confirmRevert = useCallback(async (): Promise<void> => {
    const indexes = confirmation?.indexes
    dismissConfirmation()
    try {
      const outcome = await run(() => props.revertPending(sessionId, indexes))
      setFeedback({ mode: 'revert', outcome })
      setFeedbackFiles(false)
    } catch {
      // A refused revert wrote nothing; the next read publishes whatever the Host still lists.
      await loadPending(sessionId).catch(() => {})
    }
  }, [confirmation, dismissConfirmation, loadPending, props.revertPending, run, sessionId])
  const undoLastRevert = useCallback(async (): Promise<void> => {
    try {
      const outcome = await run(() => props.undoPending(sessionId))
      setFeedback({ mode: 'undo', outcome })
      setFeedbackFiles(false)
    } catch {
      await loadPending(sessionId).catch(() => {})
    }
  }, [loadPending, props.undoPending, run, sessionId])
  // Props reach primitives that compare identity, so every handler a component prop
  // receives keeps a stable identity while its captured inputs stay unchanged.
  const revertAll = useCallback((): void => { askRevert() }, [askRevert])
  const acceptAll = useCallback((): void => { void run(() => props.acceptPending(sessionId)) },
    [props.acceptPending, run, sessionId])
  const acknowledgeAll = useCallback((): void => { void run(() => props.acknowledgePending(sessionId)) },
    [props.acknowledgePending, run, sessionId])
  const cancelSelection = useCallback((): void => { setSelected([]) }, [])
  const undoLast = useCallback((): void => { void undoLastRevert() }, [undoLastRevert])
  const confirmRestore = useCallback((): void => { void confirmRevert() }, [confirmRevert])

  // A Host that keeps an undo, and the outcome of the action that emptied the list, still deserve a bar.
  if (files.length === 0 && undo === undefined && feedback === undefined) return null

  const toggleFile = (display: string): void => {
    setSelected(current => current.includes(display) ? current.filter(item => item !== display) : [...current, display])
  }
  const selectDirectory = (node: TreeNode): void => {
    const inside = files.filter(file => file.display.startsWith(`${node.path}/`)).map(file => file.display)
    const allSelected = inside.every(path => selected.includes(path))
    setSelected(current => allSelected ? current.filter(path => !inside.includes(path)) : [...new Set([...current, ...inside])])
  }
  const toggleDirectory = (path: string): void => {
    setCollapsed(current => current.includes(path) ? current.filter(item => item !== path) : [...current, path])
  }
  const selectedIndexes = (): number[] => files.flatMap((file, index) => selected.includes(file.display) ? [index] : [])
  const counts = {
    added: files.filter(file => file.status === 'added').length,
    deleted: files.filter(file => file.status === 'deleted').length,
  }

  const restored = feedback?.outcome.restored ?? []
  const kept = feedback?.outcome.kept ?? []
  const unsupported = feedback?.outcome.unsupported ?? []
  const resultText = feedback === undefined ? '' : [
    t(feedback.mode === 'revert' ? 'pending.result.revert' : 'pending.result.undo', { count: restored.length }),
    t('pending.result.kept', { count: kept.length }),
    t('pending.result.unsupported', { count: unsupported.length }),
  ].join(' · ')
  const listedOutcomeFiles = [...kept, ...unsupported]

  const rows: React.ReactNode[] = []
  const draw = (nodes: readonly TreeNode[], depth: number): void => {
    for (const node of nodes) {
      if (node.file === undefined) {
        const isCollapsed = collapsed.includes(node.path)
        rows.push(<div key={`d:${node.path}`} className={css.dirRow} style={{ paddingLeft: 6 + depth * 14 }}>
          <button type="button" className={css.chevron} aria-label={node.path}
            aria-expanded={!isCollapsed} onClick={() => { toggleDirectory(node.path) }}>
            {isCollapsed ? <IconChevronRightOutlineRegular size={12} /> : <IconChevronDownOutlineRegular size={12} />}
          </button>
          <span className={css.dirIcon}>{isCollapsed ? <IconFolderCloseRegular size={14} /> : <IconFolderOpenRegular size={14} />}</span>
          <button type="button" className={css.dirName} onClick={() => { selectDirectory(node) }}>{node.name}/</button>
          <span className={css.count}>{node.count}</span>
        </div>)
        if (!isCollapsed) draw(node.children, depth + 1)
        continue
      }
      const file = node.file
      const status = statusLetter(file)
      const isSelected = selected.includes(file.display)
      rows.push(<div key={`f:${file.display}`} className={isSelected ? css.fileRowSelected : css.fileRow}
        style={{ paddingLeft: 6 + depth * 14 }} onClick={() => { toggleFile(file.display) }}>
        <span className={css.spacer} />
        <span className={`${css.badge} ${status.className}`}>{status.letter}</span>
        <span className={css.fileIcon}><IconDeliverDocRegular size={13} /></span>
        <span className={css.fileName}>{node.name}</span>
      </div>)
    }
  }
  draw(tree, 0)

  return <div className={`${css.dock} ${css.tab}`} data-pending-review>
    <div className={css.bar}>
      <button type="button" className={css.chevron} aria-label={open ? t('pending.collapse') : t('pending.expand')}
        aria-expanded={open} onClick={() => { setOpen(!open) }}>
        {open ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
      </button>
      <span className={css.title}>{t('pending.title')}</span>
      {files.length > 0 && <>
        <span className={css.meta}>{t('pending.files', { count: files.length })}</span>
        {counts.added > 0 && <span className={css.meta}>{t('pending.added', { count: counts.added })}</span>}
        {counts.deleted > 0 && <span className={css.meta}>{t('pending.deleted', { count: counts.deleted })}</span>}
      </>}
      <span className={css.grow} />
      {files.length > 0 && (selected.length === 0
        ? <>
          <Button size="sm" variant="ghost" className={css.revertAll} onClick={revertAll} disabled={busy}>
            {t('pending.revertAll')}
          </Button>
          <Button size="sm" onClick={acceptAll} disabled={busy}>{t('pending.acceptAll')}</Button>
          <Button size="sm" variant="primary" onClick={acknowledgeAll} disabled={busy}>
            {t('pending.confirm')}
          </Button>
        </>
        : <>
          <span className={css.meta}>{t('pending.selected', { count: selected.length })}</span>
          <Button size="sm" onClick={cancelSelection} disabled={busy}>{t('pending.cancel')}</Button>
          <button type="button" className={css.revertButton} aria-label={t('pending.revertSelected')} disabled={busy}
            onClick={() => { askRevert(selectedIndexes()) }}>
            <IconCloseOutlineRegular size={12} />
          </button>
          <button type="button" className={css.acceptButton} aria-label={t('pending.acceptSelected')} disabled={busy}
            onClick={() => { void run(() => props.acceptPending(sessionId, selected)) }}>
            <IconCheckOutlineRegular size={12} />
          </button>
        </>)}
    </div>
    {(feedback !== undefined || undo !== undefined) && <div className={css.statusRow}>
      {feedback !== undefined && <>
        <span className={css.result}>{resultText}</span>
        {listedOutcomeFiles.length > 0 && <button type="button" className={css.resultToggle} aria-expanded={feedbackFiles}
          title={listedOutcomeFiles.join('\n')} onClick={() => { setFeedbackFiles(!feedbackFiles) }}>
          {feedbackFiles ? t('pending.result.hideFiles') : t('pending.result.showFiles')}
        </button>}
        {kept.length > 0 && <span className={css.note}>{t(feedback.mode === 'revert' ? 'pending.result.keptNote' : 'pending.result.keptNoteUndo')}</span>}
        {unsupported.length > 0 && <span className={css.note}>{t('pending.result.unsupportedNote')}</span>}
        <button type="button" className={css.iconButton} aria-label={t('pending.result.dismiss')} disabled={busy}
          onClick={() => { setFeedback(undefined); setFeedbackFiles(false) }}>
          <IconCloseOutlineRegular size={12} />
        </button>
      </>}
      <span className={css.grow} />
      {undo !== undefined && <Button size="sm" variant="ghost" className={css.undoButton} disabled={busy}
        icon={<IconRefreshOutlineRegular size={12} />} onClick={undoLast}>
        {t('pending.undo')}
      </Button>}
    </div>}
    {feedback !== undefined && feedbackFiles && listedOutcomeFiles.length > 0 && <div className={css.resultFiles}>
      {kept.length > 0 && <div className={css.resultGroup}>
        <span className={css.resultGroupLabel}>{t('pending.result.keptFiles')}</span>
        {kept.map(path => <span key={`k:${path}`} className={css.resultPath}>{path}</span>)}
      </div>}
      {unsupported.length > 0 && <div className={css.resultGroup}>
        <span className={css.resultGroupLabel}>{t('pending.result.unsupportedFiles')}</span>
        {unsupported.map(path => <span key={`u:${path}`} className={css.resultPath}>{path}</span>)}
      </div>}
    </div>}
    {open && files.length > 0 && <div className={css.tree}>{rows}</div>}
    <RiskConfirmation
      open={confirmation !== undefined}
      title={t('pending.revertConfirm.title', { count: confirmation?.indexes?.length ?? files.length })}
      description={t('pending.revertConfirm.description')}
      acknowledgeLabel={t('pending.revertConfirm.acknowledge')}
      cancelLabel={t('pending.revertConfirm.keep')}
      closeLabel={t('pending.revertConfirm.close')}
      confirmLabel={t('pending.revertConfirm.confirm')}
      acknowledged={acknowledged}
      disabled={busy}
      onAcknowledgedChange={setAcknowledged}
      onCancel={dismissConfirmation}
      onConfirm={confirmRestore}
    />
  </div>
}
