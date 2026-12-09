/** Print the selected Markdown document from its preview toolbar. */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { IconDownloadOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { LoadingIndicator } from '../LoadingIndicator.tsx'
import toolbar from '../TextPreview.module.css'
import css from './MarkdownBody.module.css'
import type { MarkdownPrintResult } from './print.ts'
import type {} from './locales.ts'

type Props = PropsRuntime<'sidebar.right.tab.document.action'> & PropsLocale<'documentMarkdown'>
type ExportState = 'idle' | 'preparing' | 'read-error' | Exclude<MarkdownPrintResult, 'printed'>

const errors = {
  'read-error': 'export.readError',
  'diagram-error': 'export.diagramError',
  'plantuml-unavailable': 'export.plantumlUnavailable',
  'print-error': 'export.printError',
} as const

/**
 * Read remaining pages on demand, then print the settled preview body.
 * @param props - Selected source, its current pagination controls, and export labels.
 * @returns The toolbar action and any export feedback.
 */
export function MarkdownPdfAction({ content, filename, getBody, loadNextPage, pageReadFailed, t }: Props): ReactNode {
  const [status, setStatus] = useState<ExportState>('idle')
  const complete = content.kind === 'text' && content.eof
  useEffect(() => {
    if (status !== 'preparing' || complete) return
    if (pageReadFailed) setStatus('read-error')
    else loadNextPage?.()
  }, [status, complete, pageReadFailed, loadNextPage])
  useEffect(() => {
    if (status !== 'preparing' || !complete) return
    const source = getBody()?.querySelector<HTMLElement>('[data-document-markdown]')
    if (source === undefined || source === null) {
      setStatus('print-error')
      return
    }
    const controller = new AbortController()
    const title = filename.replace(/\.(?:md|markdown)$/iu, '') || filename
    void import('./print.ts').then(module => module.printMarkdown(source, title, controller.signal)).then(
      (result) => { if (!controller.signal.aborted) setStatus(result === 'printed' ? 'idle' : result) },
      () => { if (!controller.signal.aborted) setStatus('print-error') },
    )
    return () => { controller.abort() }
  }, [status, complete, content, filename, getBody])

  if (content.kind !== 'text') return null
  const busy = status === 'preparing'
  const label = t(busy ? 'export.preparing' : 'export.pdf')
  const error = status === 'idle' || status === 'preparing' ? undefined : errors[status]
  return <span className={css.exportControl}>
    <Tooltip label={label} side="bottom" delayMs={500}>
      <button type="button" className={toolbar.tool} data-textpreview-tool="export-pdf" aria-label={label} aria-disabled={busy}
        onClick={() => { if (!busy) setStatus('preparing') }}>
        {busy ? <LoadingIndicator inline label={label} /> : <IconDownloadOutlineRegular />}
      </button>
    </Tooltip>
    {error === undefined ? null : <span className={css.exportError} role="alert">{t(error)}</span>}
  </span>
}
