/**
 * The review tab: one turn's changed files behind a file selector, with the
 * selected file's turn-start and turn-end comparison drawn unified or side by
 * side, wrapped or scrolling, and controls to open the file itself.
 */
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconCompareSplitOutlineRegular, IconInspectOutlineRegular,
  IconNowrapFillRegular, IconTerminalOutlineRegular, IconWarningTriangleOutlineRegular, IconWrapFillRegular, Menu, PathLabel, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { fileAddressFor, isAbsoluteWorkspacePath, relativeDirectoryUnder, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceChangedFile } from '@deepseek-ai/dsh-workspace-changes/types'
import {
  changedFileUrl, changesDiffUrl, changesSummaryUrl, parseChangesReviewAddress, recordedAdditions,
} from '../changes.ts'
import type { ChangesDiffStore } from './changes-diff.ts'
import type { ChangesSummaryStore } from './changes-summary.ts'
import type { PresentedOpenController } from './present-open.ts'
import type { ChangesReviewParams } from './review-definition.ts'
import type { createReviewStore } from './review-store.ts'
import type { NS } from './locales.ts'
import { FileDiff } from './FileDiff.tsx'
import diffCss from './FileDiff.module.css'
import css from './ReviewTab.module.css'

const GROUPED = new Intl.NumberFormat('en-US')

/** Summary and comparison reads, desktop metadata, and the native open supplied by the plugin. */
export interface ReviewInjected {
  hooks: {
    changesSummary: ObservableSnapshot<ReturnType<ChangesSummaryStore['state']['getSnapshot']>>
    changesDiff: ObservableSnapshot<ReturnType<ChangesDiffStore['state']['getSnapshot']>>
    presentedOpen: ObservableSnapshot<ReturnType<PresentedOpenController['state']['getSnapshot']>>
    presentedHost: ObservableSnapshot<ReturnType<PresentedOpenController['host']['getSnapshot']>>
  }
  loadChangesSummary: ChangesSummaryStore['load']
  loadChangesDiff: ChangesDiffStore['load']
  reloadPresentedHost: PresentedOpenController['loadHost']
  revealRequest: (sessionId: SessionId, turn: number, seq: SessionSeq) => boolean
  checkLines: (url: string, signal: AbortSignal) => Promise<number[]>
  checkFile: (url: string, signal: AbortSignal) => Promise<boolean>
  openChanged: PresentedOpenController['openChanged']
}

/** The body's composed props: the tab it draws, its store, its injected face, and its copy. */
export type ReviewTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsStore<ReturnType<typeof createReviewStore>>
  & InjectFace<ReviewInjected> & PropsLocale<typeof NS> & PropsRenderSlots<'deliverables.review.file.actions'>

/** The file index a navigation names, when it names one. */
function navigatedIndex(params: unknown): number | undefined {
  const index = (params as ChangesReviewParams | undefined)?.index
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : undefined
}

/** Added and deleted line counts in the card's colors. */
function Counts({ file, t }: { file: WorkspaceChangedFile } & PropsLocale<typeof NS>): ReactNode {
  if (file.binary === true) return <span className={css.label}>{t('changes.binary')}</span>
  if (file.oversized === true) return <span className={css.label}>{t('changes.oversized')}</span>
  return <>
    <span className={css.added}>{t('changes.added', { count: GROUPED.format(file.added) })}</span>
    <span className={css.deleted}>{t('changes.deleted', { count: GROUPED.format(file.deleted) })}</span>
  </>
}

function ranges(lines: number[]): string {
  const parts: string[] = []
  let start: number | undefined
  for (const [index, line] of lines.entries()) {
    start ??= line
    if (lines[index + 1] === line + 1) continue
    parts.push(start === line ? String(line) : `${start}–${line}`)
    start = undefined
  }
  return parts.join(', ')
}

function LineCheck({ url, lines, checkLines, t }: Pick<ReviewTabProps, 'checkLines' | 't'> & {
  url: string
  lines: number[]
}): ReactNode {
  const [result, setResult] = useState<Set<number> | 'loading'>()
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const refresh = useCallback((): void => {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setResult('loading')
    void checkLines(url, controller.signal).catch(() => []).then((matched) => {
      if (!controller.signal.aborted) setResult(new Set(matched))
    })
  }, [checkLines, url])
  if (lines.length === 0) return <div>{t('review.unknown')}</div>
  const matched = result instanceof Set ? ranges(lines.filter(line => result.has(line))) : ''
  const uncertain = result instanceof Set ? ranges(lines.filter(line => !result.has(line))) : ''
  return <div className={css.lineCheck}>
    <Button size="sm" icon={<IconInspectOutlineRegular />} disabled={result === 'loading'} onClick={refresh}>{t('review.checkLines')}</Button>
    <div role="status">
      {result === 'loading' && t('diff.loading')}
      {matched && <div className={css.matched}>{t('review.match', { lines: matched })}</div>}
      {uncertain && <div className={css.uncertain}>{t('review.uncertain', { lines: uncertain })}</div>}
    </div>
  </div>
}

/**
 * The review type's body, registered under `sidebar.right.pane.tab` as `changes-review`.
 * @param props - composed slot props.
 * @returns the selected file's comparison behind the file selector, or the state that stands in for it.
 */
export function ReviewTab({
  useTabInfo, sessionId, useSessions, useChat, useStore, actions, useChangesSummary, useChangesDiff, usePresentedOpen, usePresentedHost,
  loadChangesSummary, loadChangesDiff, reloadPresentedHost, revealRequest, checkLines, checkFile, openChanged, t, renderSlot,
}: ReviewTabProps): ReactNode {
  const { tab } = useTabInfo()
  const { navigation, signal } = tab
  const coordinates = useMemo(() => parseChangesReviewAddress(tab.contentId), [tab.contentId])
  if (coordinates === undefined) throw new Error(`ui-deliverables: not a review address "${tab.contentId}"`)
  const { seq } = coordinates
  const title = useSessions(sessions => sessions.byId[sessionId]?.displayTitle)
  const cwd = useSessions(sessions => selectSessionDirectory(sessions, sessionId))
  const idle = useSessions(sessions => sessions.phase === 'ready' && sessions.ids.includes(sessionId)
    && sessions.byId[sessionId]?.running === false)
  const prompts = useChat(chat => chat.nodes.turnDataSource(coordinates.turn, 'user'))
  const subscribe = useCallback((notify: () => void) => prompts.subscribe(notify), [prompts])
  const requests = useSyncExternalStore(subscribe, () => prompts.getSnapshot())
  const [missingRequest, setMissingRequest] = useState<number>()
  const quotes = useMemo(() => requests.flatMap((request) => {
    if (request.seq >= seq) return []
    const text = request.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (!text.trim()) return []
    const reveal = (): void => {
      const found = revealRequest(sessionId, coordinates.turn, SessionSeq(request.seq))
      setMissingRequest(found ? undefined : request.seq)
    }
    return [{ seq: request.seq, text, reveal }]
  }), [requests, seq, revealRequest, sessionId, coordinates.turn])
  const recorded = useChangesSummary(value => value[changesSummaryUrl(sessionId, seq)])
  const mismatch = coordinates.sessionId !== sessionId || (typeof recorded === 'object' && recorded.turn !== coordinates.turn)
  const summary = !mismatch && typeof recorded === 'object' ? recorded : undefined
  const state = useStore(store => store.byTab[tab.id])
  const host = usePresentedHost(value => value)
  // Every navigation to this tab applies its file index once; the first one seeds the tab's choices.
  useEffect(() => {
    if (state?.navigated === navigation.revision) return
    actions.navigated(tab.id, navigation.revision, navigatedIndex(navigation.params) ?? state?.index ?? 0)
  }, [state, navigation.revision, navigation.params, actions, tab.id])
  useEffect(() => {
    const forget = (): void => { actions.forget(tab.id) }
    signal.addEventListener('abort', forget, { once: true })
    return () => { signal.removeEventListener('abort', forget) }
  }, [signal, actions, tab.id])
  const readSummary = useCallback((): void => { void loadChangesSummary(sessionId, seq) }, [loadChangesSummary, sessionId, seq])
  useEffect(() => {
    if (!mismatch && recorded === undefined) readSummary()
  }, [mismatch, recorded, readSummary])
  useEffect(() => {
    if (host === null) void reloadPresentedHost()
  }, [host, reloadPresentedHost])
  const files = summary?.files ?? []
  // Listed paths are relative to the directory the turn started in, which the Session may have left since.
  const turnCwd = summary?.cwd
  // A navigated index the summary does not list falls back to the first file.
  const index = state !== undefined && files[state.index] !== undefined ? state.index : 0
  const file = files[index]
  const ready = idle && turnCwd !== undefined && isAbsoluteWorkspacePath(turnCwd) && turnCwd === cwd
  const local = ready && file !== undefined && relativeDirectoryUnder(turnCwd, resolveWorkspacePath(turnCwd, file.path)) !== undefined
  const [denied, setDenied] = useState<string>()
  const url = changedFileUrl(sessionId, seq, index)
  const openFile = async (): Promise<void> => {
    if (!local) return
    const allowed = await checkFile(url, signal).catch(() => false)
    if (signal.aborted) return
    setDenied(allowed ? undefined : url)
    if (allowed) tab.actions.openResource(fileAddressFor(sessionId, turnCwd, file.path))
  }
  const diffUrl = changesDiffUrl(sessionId, seq, index)
  const diffState = useChangesDiff(value => file === undefined ? undefined : value[diffUrl])
  useEffect(() => {
    if (file !== undefined && diffState === undefined) void loadChangesDiff(sessionId, seq, index)
  }, [file, diffState, sessionId, seq, index, loadChangesDiff])
  const lines = useMemo(() => {
    if (summary === undefined) return
    if (typeof diffState !== 'object') return diffState === 'missing' ? summary.recordedLines?.[index] : undefined
    if (diffState.kind === 'unavailable') {
      if (['session', 'event', 'index', 'denied'].includes(diffState.reason)) return
      return summary.recordedLines?.[index]
    }
    if (diffState.kind === 'text' && diffState.recovered) return summary.recordedLines?.[index]
    return [...recordedAdditions(diffState).keys()]
  }, [diffState, summary, index])
  const phase = usePresentedOpen(value => file === undefined ? undefined : value[changedFileUrl(sessionId, seq, index)])
  const [menuOpen, setMenuOpen] = useState(false)
  const split = state?.split === true
  const wrap = state?.wrap === true
  const native = host !== null && host !== 'error' && host.available && phase !== 'nativeUnavailable'
  const summaryState = mismatch ? 'missing' : typeof recorded === 'object' ? 'ready' : recorded ?? 'loading'
  const closeMenu = useCallback((): void => { setMenuOpen(false) }, [])
  const selectFile = useCallback((id: string): void => {
    actions.selected(tab.id, Number(id))
    setMenuOpen(false)
  }, [actions, tab.id])
  const retryDiff = useCallback((): void => { void loadChangesDiff(sessionId, seq, index) }, [loadChangesDiff, sessionId, seq, index])
  return (
    <div className={`${diffCss.root} ${css.root}`} data-changes-review data-review-state={summaryState}>
      <div className={diffCss.header}>
        {file === undefined
          ? <span className={css.selectorLabel}>{t('review.title', { turn: String(coordinates.turn) })}</span>
          : <Menu className={css.selector} open={menuOpen} autoFocus portal align="start" dense onClose={closeMenu}
            anchor={<button type="button" className={css.selectorButton} aria-haspopup="menu" aria-expanded={menuOpen}
              aria-label={t('review.selectFile')} title={file.display} data-review-file={file.path}
              onClick={() => { setMenuOpen(value => !value) }}>
              <PathLabel path={file.display} />
              <IconChevronDownOutlineRegular size={12} />
            </button>}
            items={files.map((entry, at) => ({ id: String(at), label: <span className={css.item}>
              <span className={css.itemPath}>{entry.display}</span>
              <span className={css.itemCounts}><Counts file={entry} t={t} /></span>
            </span> }))}
            selectedId={String(index)}
            onSelect={selectFile} />}
        {file !== undefined && <span className={css.counts}><Counts file={file} t={t} /></span>}
        <span className={css.tools}>
          <Tooltip label={t(split ? 'review.unified' : 'review.split')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-pressed={split} aria-label={t('review.splitAria')} data-review-tool="split"
              onClick={() => { actions.toggledSplit(tab.id) }}>
              <IconCompareSplitOutlineRegular className={css.compareIcon} />
            </button>
          </Tooltip>
          <Tooltip label={t(wrap ? 'review.nowrap' : 'review.wrap')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-pressed={wrap} aria-label={t('review.wrapAria')} data-review-tool="wrap"
              onClick={() => { actions.toggledWrap(tab.id) }}>
              {wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
            </button>
          </Tooltip>
          {ready && file !== undefined && <Tooltip label={t('review.terminal')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-label={t('review.terminal')} data-review-tool="terminal"
              onClick={() => { tab.actions.openTab('terminal', { params: { expectedCwd: turnCwd } }) }}>
              <IconTerminalOutlineRegular />
            </button>
          </Tooltip>}
          {local && <Tooltip label={t('review.openFile')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-label={t('review.openFileAria', { name: file.display })} data-review-tool="open-file"
              onClick={() => { void openFile() }}>
              <IconInspectOutlineRegular />
            </button>
          </Tooltip>}
          {local && renderSlot('deliverables.review.file.actions', {
            actionUrl: changedFileUrl(sessionId, seq, index), available: native,
            pending: phase === 'opening' || phase === 'revealing',
            onAction: (action, application) => openChanged(sessionId, seq, index, action, application),
          })}
        </span>
      </div>
      {file !== undefined && (!local || denied === url) && <div role="status" className={css.caution}>
        <IconWarningTriangleOutlineRegular size={16} aria-hidden="true" />
        <span>{turnCwd !== cwd ? t('review.moved', { cwd: cwd ?? '—' }) : t('review.readOnly')}</span>
      </div>}
      {file !== undefined && <details className={css.record}>
        <summary>{t('review.record', { cwd: turnCwd ?? '—' })}</summary>
        <div className={css.source}>
          <span>{title} {t('review.title', { turn: String(coordinates.turn) })}</span>
          <code>{sessionId}</code>
        </div>
        {quotes.map(quote => <div className={css.request} key={quote.seq}>
          <blockquote>{quote.text}</blockquote>
          <Button size="sm" className={css.jump} onClick={quote.reveal}>{t('review.revealRequest')}</Button>
          {missingRequest === quote.seq && <div role="status">{t('review.requestUnavailable')}</div>}
        </div>)}
        {local && lines
          ? <LineCheck key={diffUrl} url={diffUrl} lines={lines} checkLines={checkLines} t={t} />
          : local && <div>{t('review.unknown')}</div>}
        <div className={css.scope}>{t('review.scope')}</div>
      </details>}
      {summaryState === 'loading' && <p className={diffCss.status} role="status">{t('diff.loading')}</p>}
      {summaryState !== 'ready' && summaryState !== 'loading' && <div className={diffCss.status}>
        <span role="status">{t(summaryState === 'missing' ? 'diff.summaryMissing' : `diff.${summaryState}`)}</span>
        {!mismatch && <Button size="sm" onClick={readSummary}>{t('presented.retry')}</Button>}
      </div>}
      {file !== undefined && <FileDiff state={diffState} split={split} wrap={wrap} t={t}
        retry={retryDiff} />}
    </div>
  )
}
