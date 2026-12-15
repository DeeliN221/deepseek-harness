/** Each open dialog owns its excerpt, transient history and in-flight request. */
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconSendOutlineRegular, IconStopFillRegular, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DocumentQuestion } from '../types.ts'
import { SelectionAsk } from './SelectionAsk.tsx'
import css from './SelectionChat.module.css'

/** The active session supplies the model route only. */
export type AskSelection = (input: DocumentQuestion, signal: AbortSignal) => Promise<RemoteResult<string>>
type Props = PropsLocale<'sidebarDocumentPreview'> & { askSelection: AskSelection }

/**
 * Offer a temporary conversation for a selection in one document body.
 * @param props - scoped preview element, model callback and localized labels.
 * @returns the selection action or its dialog, without replacing the document.
 */
export function SelectionChat({ container, t, askSelection }: Props & { container: RefObject<HTMLElement | null> }): ReactNode {
  const [selection, setSelection] = useState('')
  const close = useCallback(() => { setSelection('') }, [])
  return selection === ''
    ? <SelectionAsk container={container} label={t('selection.ask')} onAsk={setSelection} />
    : <Questions selection={selection} t={t} askSelection={askSelection} close={close} />
}

function Questions({ selection, t, askSelection, close }: Props & { selection: string; close: () => void }): ReactNode {
  const [history, setHistory] = useState<DocumentQuestion['history']>([])
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState('')
  const [failed, setFailed] = useState(false)
  const request = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const log = useRef<HTMLDivElement>(null)
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const view = log.current
    if (view) view.scrollTop = view.scrollHeight
  }, [pending, history])
  const tooLong = selection.length > 16000
  const send = async (): Promise<void> => {
    const question = draft.trim()
    if (!question || request.current || tooLong) return
    const controller = new AbortController()
    request.current = controller
    setPending(question)
    setFailed(false)
    setDraft('')
    try {
      const recent = history.slice(-6).map(turn => ({ ...turn, answer: turn.answer.slice(0, 8000) }))
      const result = await askSelection({ selection, question, history: recent }, controller.signal)
      if (controller.signal.aborted) return
      if (result.ok) setHistory([...history, { question, answer: result.value }])
      else {
        setFailed(true)
        setDraft(question)
      }
    } catch (_unavailable) {
      if (controller.signal.aborted) return
      setFailed(true)
      setDraft(question)
    } finally {
      if (!controller.signal.aborted) {
        request.current = null
        setPending('')
      }
    }
  }
  const stop = (): void => {
    request.current?.abort()
    request.current = null
    setDraft(pending)
    setPending('')
    input.current?.focus()
  }
  const submit = (): void => { input.current?.focus(); void send() }
  const label = t(pending ? 'selection.stop' : 'selection.send')
  return <Modal open title={t('selection.title')} closeLabel={t('selection.close')} onClose={close}
    className={css.dialog ?? ''} contentClassName={css.content ?? ''}>
    <blockquote className={css.quote} dir="auto">{selection}</blockquote>
    <div className={css.log} role="log" ref={log}>
      {history.map(({ question, answer }, index) => <div key={index}>
        <p className={css.question} dir="auto">{question}</p>
        <p dir="auto">{answer}</p>
      </div>)}
      {pending && <><p className={css.question} dir="auto">{pending}</p><p role="status">{t('selection.wait')}</p></>}
    </div>
    {tooLong || failed ? <p className={css.hint} role="alert">{t(tooLong ? 'selection.limit' : 'selection.error')}</p>
      : <p className={css.hint}>{t('selection.note')}</p>}
    {!tooLong && <div className={css.composer}>
      <textarea data-modal-autofocus ref={input} rows={2} maxLength={2000} readOnly={!!pending}
        aria-label={t('selection.input')} placeholder={t('selection.input')} value={draft}
        onChange={(event) => { setDraft(event.currentTarget.value) }} onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
          event.preventDefault()
          void send()
        }} />
      <Tooltip label={label} portal>
        <Button variant="primary" aria-label={label} disabled={!pending && !draft.trim()}
          icon={pending ? <IconStopFillRegular /> : <IconSendOutlineRegular />}
          onClick={pending ? stop : submit} />
      </Tooltip>
    </div>}
  </Modal>
}
