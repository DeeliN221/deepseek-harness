/** Turn changes use a compact single-file card or a header over the turn's file tree. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import {
  FileTypeIcon, HoverCard, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconChevronUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { changesDiffUrl, type ChangesSummary } from '../changes.ts'
import type { DeliverablesInjected } from './Deliverables.tsx'
import { buildChangedFilesTree, changedFilesRows } from '../changed-files-tree.ts'
import { FileDiff } from './FileDiff.tsx'
import diffCss from './FileDiff.module.css'
import { basename } from './turn-deliverables.ts'
import type { NS } from './locales.ts'
import css from './ChangedFiles.module.css'

type PreviewProps = Pick<InjectFace<DeliverablesInjected>, 'useChangesDiff' | 'loadChangesDiff'>
  & Pick<SessionStandardProps, 'sessionId'>

/** File rows shown before the fold; the design's summary height for a closing message. */
const COLLAPSED_ROWS = 4

/** Indent of one nesting level, which is also the left padding of a top-level row. */
const INDENT = 14

const GROUPED = new Intl.NumberFormat('en-US')

/** Added and deleted line counts in the card's colors. */
function Counts({ added, deleted, t }: { added: number; deleted: number } & PropsLocale<typeof NS>) {
  return <>
    <span className={css.added}>{t('changes.added', { count: GROUPED.format(added) })}</span>
    <span className={css.deleted}>{t('changes.deleted', { count: GROUPED.format(deleted) })}</span>
  </>
}

/**
 * Render one turn's changed files as a directory tree. The header opens the
 * turn's review on its first file. A single file uses only the header; it and
 * every file row preview their comparison after a 500ms hover; a directory row
 * folds the files below it, and the bottom control lifts the fold.
 * @param props - the recorded summary, the review opener, and localized copy.
 * @returns the card.
 */
export function ChangedFiles({ changes, openReview, t, sessionId, useChangesDiff, loadChangesDiff }: {
  /** The served summary with the sequence of the event that announced it; paths resolve against its `cwd`. */
  changes: Pick<ChangesSummary, 'cwd' | 'files' | 'total' | 'added' | 'deleted'> & { seq: number }
  /** Open the turn's review on the file at an original summary index. */
  openReview: (index: number) => void
} & PropsLocale<typeof NS> & PreviewProps) {
  const cardRef = useRef<HTMLDivElement>(null)
  const pathDescriptionId = useId()
  const [expanded, setExpanded] = useState(false)
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set())
  const singleFile = changes.total === 1 ? changes.files[0] : undefined
  const tree = useMemo(() => buildChangedFilesTree(changes.files), [changes.files])
  const layout = useMemo(
    () => changedFilesRows(tree, { budget: expanded ? Number.POSITIVE_INFINITY : COLLAPSED_ROWS, closed }),
    [tree, expanded, closed],
  )
  const foldable = layout.folded || expanded || closed.size > 0
  const truncated = changes.files.length < changes.total
  const counts = { count: changes.files.length, total: changes.total }
  const expandLimited = truncated && foldable && !expanded ? t('changes.expandLimited', counts) : undefined
  const foldDirectory = useCallback((path: string): void => {
    setClosed((current) => {
      const next = new Set(current)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }, [])
  const toggleFold = useCallback((): void => {
    // Lifting or restoring the fold covers the whole tree, so a directory the reader closed reopens with it.
    setClosed(current => current.size === 0 ? current : new Set())
    setExpanded(value => !value)
  }, [])
  const header = <button type="button" className={css.header}
    aria-label={singleFile === undefined ? t('changes.openReview') : t('changes.viewDiff', { name: singleFile.display })}
    aria-describedby={singleFile === undefined ? undefined : pathDescriptionId}
    onClick={() => { openReview(0) }}>
    <span className={css.tile}>
      {singleFile === undefined ? <FileTypeIcon kind="code" size={20} /> : <FileTypeIcon path={singleFile.path} size={20} />}
    </span>
    <span className={css.titles}>
      <span className={css.title}>{singleFile === undefined
        ? t('changes.title', { count: String(changes.total) })
        : t('changes.singleTitle', { name: basename(singleFile.path) })}</span>
      <span className={css.stat}>
        <span className={css.statCounts}>{singleFile?.binary === true ? t('changes.binary')
          : singleFile?.oversized === true ? t('changes.oversized')
            : <Counts t={t} added={changes.added} deleted={changes.deleted} />}</span>
        <span className={css.previewHint}>{t('presented.preview')}</span>
      </span>
    </span>
  </button>
  return <div ref={cardRef} className={css.card} data-changed-files data-single={singleFile !== undefined || undefined}>
    {singleFile === undefined ? header : <>
      <HoverCard variant="preview" widthAnchorRef={cardRef} openDelayMs={500} anchor={header}
        content={<ChangedFilePreview sessionId={sessionId} seq={changes.seq} index={0}
          display={resolveWorkspacePath(changes.cwd, singleFile.path)} useChangesDiff={useChangesDiff}
          loadChangesDiff={loadChangesDiff} t={t} />} />
      <span id={pathDescriptionId} hidden>{resolveWorkspacePath(changes.cwd, singleFile.path)}</span>
    </>}
    {singleFile === undefined && <ul className={css.list}>
      {layout.rows.map((row) => {
        const leaf = row.node.file
        if (leaf === undefined) {
          return <li key={row.node.path}>
            <button type="button" className={css.directory} style={{ paddingLeft: INDENT * (row.depth + 1) }}
              aria-label={row.node.path} aria-expanded={row.folded !== true}
              onClick={() => { foldDirectory(row.node.path) }}>
              <span className={css.chevron}>
                {row.folded === true ? <IconChevronRightOutlineRegular /> : <IconChevronDownOutlineRegular />}
              </span>
              <span className={css.directoryName}>{row.node.name}/</span>
              <span className={css.directoryCount}>{row.node.count}</span>
            </button>
          </li>
        }
        const { file, index } = leaf
        return <li key={row.node.path}>
          <HoverCard variant="preview" widthAnchorRef={cardRef} openDelayMs={500}
            content={<ChangedFilePreview sessionId={sessionId} seq={changes.seq} index={index}
              display={resolveWorkspacePath(changes.cwd, file.path)}
              useChangesDiff={useChangesDiff} loadChangesDiff={loadChangesDiff} t={t} />}
            anchor={<button type="button" className={css.row}
              style={{ paddingLeft: INDENT * (row.depth + 1) }}
              aria-label={t('changes.viewDiff', { name: file.display })}
              aria-describedby={`${pathDescriptionId}-${index}`}
              onClick={() => { openReview(index) }}>
              <span className={css.spacer} />
              <span className={css.path}>{row.node.name}</span>
              <span className={css.counts}>
                {file.binary === true ? t('changes.binary')
                  : file.oversized === true ? t('changes.oversized')
                    : <Counts t={t} added={file.added} deleted={file.deleted} />}
              </span>
            </button>} />
          <span id={`${pathDescriptionId}-${index}`} hidden>{resolveWorkspacePath(changes.cwd, file.path)}</span>
        </li>
      })}
    </ul>}
    {truncated && expandLimited === undefined && <div className={css.truncated}>{t('changes.truncated', counts)}</div>}
    {foldable && <button type="button" className={css.toggle}
      aria-expanded={expanded}
      aria-label={expandLimited ?? t(expanded ? 'changes.collapseAria' : 'changes.expandAria', counts)}
      onClick={toggleFold}>
      <span>{expandLimited ?? t(expanded ? 'changes.collapse' : 'changes.all', counts)}</span>
      {expanded ? <IconChevronUpOutlineRegular /> : <IconChevronDownOutlineRegular />}
    </button>}
  </div>
}

/** Mounted only while its hover card is open, so passing over a row does not read a comparison. */
function ChangedFilePreview({ sessionId, seq, index, display, useChangesDiff, loadChangesDiff, t }: PreviewProps & {
  seq: number
  index: number
  display: string
} & PropsLocale<typeof NS>) {
  const state = useChangesDiff(value => value[changesDiffUrl(sessionId, seq, index)])
  useEffect(() => {
    if (state === undefined) void loadChangesDiff(sessionId, seq, index)
  }, [state, sessionId, seq, index, loadChangesDiff])
  const retry = useCallback((): void => { void loadChangesDiff(sessionId, seq, index) }, [loadChangesDiff, sessionId, seq, index])
  return <div className={`${diffCss.root} ${css.preview}`} data-changes-hover-preview>
    <div className={diffCss.header}><span className={css.previewPath} data-changes-preview-path>{display}</span></div>
    <FileDiff state={state} split={false} wrap={false} t={t} retry={retry} />
  </div>
}
