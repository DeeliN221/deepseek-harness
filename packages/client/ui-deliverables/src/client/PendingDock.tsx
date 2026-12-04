/** The Session's accumulated file-level changes, docked above the composer as a collapsible icon tree. */
import { useEffect, useMemo, useState } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconDeliverDocRegular, IconFolderCloseRegular, IconFolderOpenRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  InjectFace, PropsLocale, PropsRuntime, SessionStandardProps,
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
  /** Mark every recorded turn reviewed. */
  acknowledgePending: (sessionId: SessionId) => Promise<boolean>
}

/** Full props of the dock entry above the composer. */
export type PendingDockProps = PropsRuntime<'conversation.composer.dock'>
  & Pick<SessionStandardProps, 'sessionId'>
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
 * whole directory is selected before accepting or reverting it.
 * @param props - the Session, the pending observable, its actions, and the localized copy.
 * @returns the dock entry, or null while nothing is pending.
 */
export function PendingDock(props: PendingDockProps) {
  const { sessionId, t } = props
  const url = pendingChangesUrl(sessionId)
  const state: PendingState | undefined = props.usePending(snapshot => snapshot[url])
  const [open, setOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<readonly string[]>([])
  const [busy, setBusy] = useState(false)
  const loadPending = props.loadPending
  useEffect(() => { void loadPending(sessionId) }, [sessionId, loadPending])

  const files = state === undefined || state === 'loading' || state === 'missing' ? [] : state.files
  const tree = useMemo(() => buildTree(files), [files])
  if (files.length === 0) return null

  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await action()
      setSelected([])
      await props.loadPending(sessionId)
    } finally {
      setBusy(false)
    }
  }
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

  return <div className={css.dock}>
    <div className={css.bar}>
      <button type="button" className={css.chevron} aria-label={open ? t('pending.collapse') : t('pending.expand')}
        aria-expanded={open} onClick={() => { setOpen(!open) }}>
        {open ? <IconChevronDownOutlineRegular size={12} /> : <IconChevronRightOutlineRegular size={12} />}
      </button>
      <span className={css.title}>{t('pending.title')}</span>
      <span className={css.meta}>{t('pending.files', { count: files.length })}</span>
      {counts.added > 0 && <span className={css.meta}>{t('pending.added', { count: counts.added })}</span>}
      {counts.deleted > 0 && <span className={css.meta}>{t('pending.deleted', { count: counts.deleted })}</span>}
      <span className={css.grow} />
      {selected.length === 0
        ? <>
          <Button size="sm" onClick={() => { void run(() => props.acceptPending(sessionId)) }} disabled={busy}>{t('pending.acceptAll')}</Button>
          <Button size="sm" variant="primary" onClick={() => { void run(() => props.acknowledgePending(sessionId)) }} disabled={busy}>
            {t('pending.confirm')}
          </Button>
        </>
        : <>
          <span className={css.meta}>{t('pending.selected', { count: selected.length })}</span>
          <Button size="sm" onClick={() => { setSelected([]) }} disabled={busy}>{t('pending.cancel')}</Button>
          <button type="button" className={css.revertButton} aria-label={t('pending.revertSelected')} disabled={busy}
            onClick={() => { void run(() => props.revertPending(sessionId, selectedIndexes())) }}>
            <IconCloseOutlineRegular size={12} />
          </button>
          <button type="button" className={css.acceptButton} aria-label={t('pending.acceptSelected')} disabled={busy}
            onClick={() => { void run(() => props.acceptPending(sessionId, selected)) }}>
            <IconCheckOutlineRegular size={12} />
          </button>
        </>}
    </div>
    {open && <div className={css.tree}>{rows}</div>}
  </div>
}
