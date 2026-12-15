/** Each open panel owns its excerpt, transient history and in-flight request. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconSendOutlineRegular, IconStopFillRegular, IconCloseOutlineRegular, MarkdownText, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DocumentQuestion } from '../types.ts'
import { SelectionAsk } from './SelectionAsk.tsx'
import css from './SelectionChat.module.css'

/** Stream provisional Markdown and return the final answer on success. */
export type AskSelection = (input: DocumentQuestion, signal: AbortSignal, onDelta: (text: string) => void) => Promise<string | undefined>
type Props = PropsLocale<'sidebarDocumentPreview'> & { askSelection: AskSelection; path: string }

/**
 * Offer a temporary conversation for a selection in one document body.
 * @param props - scoped preview element, model callback and localized labels.
 * @returns the selection action or its panel, without replacing the document.
 */
export function SelectionChat({ container, path, t, askSelection }: Props & { container: RefObject<HTMLElement | null> }): ReactNode {
  const [selection, setSelection] = useState('')
  const [nearby, setNearby] = useState('')
  const ask = useCallback((text: string, vicinity: string) => {
    setSelection(text)
    setNearby(vicinity)
  }, [])
  const close = useCallback(() => { setSelection(''); setNearby('') }, [])
  return selection === ''
    ? <SelectionAsk container={container} label={t('selection.ask')} onAsk={ask} />
    : <Questions selection={selection} path={path} nearby={nearby} t={t} askSelection={askSelection} close={close} />
}

function Questions({ selection, nearby, path, t, askSelection, close }: Props & {
  selection: string
  nearby: string
  close: () => void
}): ReactNode {
  const [history, setHistory] = useState<DocumentQuestion['history']>([])
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState('')
  const [partial, setPartial] = useState('')
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const [includeSession, setIncludeSession] = useState(false)
  const request = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const labels = useMemo(() => ({
    code: { copyLabel: t('code.copy'), copiedLabel: t('code.copied'), toolbarLabels: {
      codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap'),
    } }, footnotes: t('footnotes'),
  }), [t])
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const view = log.current
    if (expanded && view && follow.current && (history.length || pending || failed)) view.scrollTop = view.scrollHeight
  }, [expanded, pending, partial, history, failed])
  const tooLong = selection.length > 16000
  const stop = (): void => {
    request.current?.abort()
    request.current = null
    setPending('')
    setPartial('')
    input.current?.focus()
  }
  const send = async (): Promise<void> => {
    const question = draft.trim()
    if (!question || request.current || tooLong) return
    const controller = new AbortController()
    request.current = controller
    follow.current = true
    setPending(question)
    setFailed(false)
    try {
      const answer = await askSelection({ selection, question, path, includeSession,
        ...(nearby && nearby !== selection ? { nearby } : {}),
        history: history.slice(-6).map(turn => ({ ...turn, answer: turn.answer.slice(0, 8000) })),
      }, controller.signal, (delta) => {
        if (!controller.signal.aborted) setPartial(text => text + delta)
      })
      if (controller.signal.aborted) return
      if (answer) {
        setHistory([...history, { question, answer }])
        setDraft('')
      } else setFailed(true)
    } catch (_error) {
      // A transport failure leaves the draft available for retry.
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) {
        request.current = null
        setPending('')
        setPartial('')
      }
    }
  }
  const submit = (): void => { void send() }
  const title = t('selection.title')
  const action = pending ? t('selection.stop') : t('selection.send')
  return <section aria-label={title} className={css.panel} data-expanded={expanded}>
    <header className={css.header}>
      <button className={css.toggle} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {title}{pending && !expanded && <span role="status">{t('selection.wait')}</span>}
      </button>
      <Tooltip label={t('selection.close')}><Button size="sm" variant="ghost" icon={<IconCloseOutlineRegular />}
        aria-label={t('selection.close')} onClick={close} /></Tooltip>
    </header>
    <div hidden={!expanded} className={css.body}>
      <div ref={log} className={css.log} onScroll={({ currentTarget: view }) => {
        if (view.clientHeight) follow.current = view.scrollHeight - view.scrollTop - view.clientHeight < 32
      }}>
        <blockquote className={css.quote}>{selection}</blockquote>
        <p className={css.hint}>{t('selection.note')}</p>
        {tooLong && <p role="alert">{t('selection.limit')}</p>}
        <div role="log" aria-label={title}>
          {history.map(({ question, answer }, index) => <div key={index}>
            <p className={css.question}>{question}</p>
            <MarkdownText text={answer} labels={labels} omitHtml />
          </div>)}
          {pending && <p className={css.question}>{pending}</p>}
          {pending && (partial ? <MarkdownText streaming text={partial} labels={labels} omitHtml />
            : <span role="status">{t('selection.wait')}</span>)}
        </div>
        {failed && <p role="alert">{t('selection.error')}</p>}
      </div>
      <label className={css.scope}><input type="checkbox" checked={includeSession} disabled={!!pending}
        onChange={event => setIncludeSession(event.currentTarget.checked)} />{t('selection.session')}</label>
      <div className={css.composer}>
        <textarea ref={input} rows={2} maxLength={2000} aria-label={t('selection.input')} placeholder={t('selection.input')}
          readOnly={!!pending} value={pending ? '' : draft} onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
            event.preventDefault()
            void send()
          }} />
        <Tooltip label={action}><Button size="sm" variant="primary" aria-label={action}
          icon={pending ? <IconStopFillRegular /> : <IconSendOutlineRegular />}
          disabled={!pending && (tooLong || !draft.trim())} onClick={pending ? stop : submit} /></Tooltip>
      </div>
    </div>
  </section>
}
