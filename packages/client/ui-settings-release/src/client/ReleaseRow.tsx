/** Settings row listing this device's release position, its sets, and the switch actions. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './ReleaseRow.module.css'

/** One set as the status route reports it. */
interface SetListing {
  readonly id: string
  readonly version: string
  readonly verifiedAt: string | null
  readonly current: boolean
}

/** The status route's body. */
interface ReleaseStatusView {
  readonly current: string | null
  readonly previous: string | null
  readonly sets: readonly SetListing[]
  readonly rejected: readonly { readonly directory: string; readonly reason: string }[]
  readonly corruptLedgerLines: readonly number[]
  readonly switching: boolean
  readonly pending: { readonly phase: string; readonly targetSetId: string; readonly requestedAt: string } | null
}

/** Reading states the row renders. */
type ReadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly status: ReleaseStatusView }
  | { readonly kind: 'failed' }

/** What the switch action is doing right now. */
type ActionState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'confirm'; readonly target: string }
  | { readonly kind: 'waiting'; readonly target: string }
  | { readonly kind: 'done'; readonly target: string }
  | { readonly kind: 'not-taken'; readonly target: string }
  | { readonly kind: 'refused'; readonly message: string }

/** How long the row waits for the restarted host before it stops polling. */
const WAIT_MS = 90_000

/** How often it asks the restarted host where it is. */
const POLL_MS = 1_500

/**
 * Render the release row.
 *
 * The panel reads the same route the switch will use, and shows an unreadable
 * history as an error instead of an empty list: a device whose ledger cannot be
 * read is exactly the case where "no versions" would be a lie.
 * @param props - localized copy supplied by the slot.
 * @returns the settings row.
 */
export function ReleaseRow({ t }: PropsRuntime<'settings.general.item'> & PropsLocale<'settings.release'>) {
  const [state, setState] = useState<ReadState>({ kind: 'loading' })
  const [action, setAction] = useState<ActionState>({ kind: 'idle' })
  const poll = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  const read = useCallback(async (): Promise<ReleaseStatusView | null> => {
    try {
      const response = await fetch('api/release/status', { headers: { accept: 'application/json' } })
      if (!response.ok) return null
      return await response.json() as ReleaseStatusView
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    const lifetime = new AbortController()
    void (async () => {
      const status = await read()
      if (lifetime.signal.aborted) return
      setState(status === null ? { kind: 'failed' } : { kind: 'ready', status })
    })()
    return () => { lifetime.abort() }
  }, [read])

  useEffect(() => () => { if (poll.current !== undefined) clearInterval(poll.current) }, [])

  /**
   * Ask the host to switch, then keep asking it where it is while it restarts.
   * @param target - set identity to switch to.
   */
  const request = useCallback((target: string): void => {
    setAction({ kind: 'waiting', target })
    if (poll.current !== undefined) clearInterval(poll.current)
    const deadline = Date.now() + WAIT_MS
    poll.current = setInterval(() => {
      void (async () => {
        const status = await read()
        if (Date.now() > deadline) {
          clearInterval(poll.current)
          poll.current = undefined
          setAction({ kind: 'refused', message: t('network') })
          return
        }
        if (status === null) return
        setState({ kind: 'ready', status })
        if (status.pending !== null) return
        clearInterval(poll.current)
        poll.current = undefined
        setAction(status.current === target ? { kind: 'done', target } : { kind: 'not-taken', target })
      })()
    }, POLL_MS)
    void (async () => {
      try {
        const response = await fetch('api/release/switch', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ targetSetId: target }),
        })
        if (response.ok) return
        const body = await response.json() as { error?: { message?: string } }
        clearInterval(poll.current)
        poll.current = undefined
        setAction({ kind: 'refused', message: body.error?.message ?? `HTTP ${String(response.status)}` })
      } catch {
        // The restart can close this connection before the answer arrives; the
        // poll above is what decides whether the switch took.
      }
    })()
  }, [read, t])

  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('title')}</div>
      <div className={css.description}>{t('description')}</div>
      {state.kind === 'loading' && <div className={css.detail}>{t('loading')}</div>}
      {state.kind === 'failed' && <div className={css.detail}>{t('failed')}</div>}
      {state.kind === 'ready' && <Ready
        t={t}
        status={state.status}
        action={action}
        onConfirm={(target) => { setAction({ kind: 'confirm', target }) }}
        onSwitch={request}
        onCancel={() => { setAction({ kind: 'idle' }) }}
      />}
    </div>
  </div>
}

/**
 * Render the position once it is known.
 * @param props - localized copy, the reported status, and the switch actions.
 * @returns the position, the listings, and the actions.
 */
function Ready({ t, status, action, onConfirm, onSwitch, onCancel }: {
  readonly t: PropsLocale<'settings.release'>['t']
  readonly status: ReleaseStatusView
  readonly action: ActionState
  readonly onConfirm: (target: string) => void
  readonly onSwitch: (target: string) => void
  readonly onCancel: () => void
}) {
  const current = status.sets.find(set => set.id === status.current)
  const busy = action.kind === 'waiting' || status.pending !== null
  return <>
    <div className={css.detail}>
      {t('current')}: {current === undefined ? t('none') : `${current.version} · ${current.id}`}
    </div>
    <div className={css.detail}>
      {t('previous')}: {status.previous ?? t('none')}
    </div>
    {!status.switching && <div className={css.detail}>{t('readOnly')}</div>}
    {status.pending !== null && <div className={css.detail}>
      {t('pending')}: {status.pending.targetSetId} · {status.pending.phase}
    </div>}
    {action.kind === 'waiting' && <div className={css.detail}>{t('queued')}</div>}
    {action.kind === 'done' && <div className={css.detail}>{t('done')}</div>}
    {action.kind === 'not-taken' && <div className={css.detail}>{t('didNotTake')}</div>}
    {action.kind === 'refused' && <div className={css.detail}>{t('refused')}: {action.message}</div>}
    {action.kind === 'confirm' && <div className={css.confirm}>
      <div className={css.detail}>{t('confirmRestart')}</div>
      <div className={css.actions}>
        <button type="button" className={css.primary} onClick={() => { onSwitch(action.target) }}>{t('confirm')}</button>
        <button type="button" className={css.secondary} onClick={onCancel}>{t('cancel')}</button>
      </div>
    </div>}
    {status.sets.length > 0 && <ul className={css.list}>
      {status.sets.slice(0, 5).map(set => <li key={set.id} className={css.detail}>
        {set.version} · {set.verifiedAt === null ? t('unverified') : t('verified')}
        {set.current && ` · ${t('current')}`}
        {!set.current && status.switching && !busy && action.kind !== 'confirm' && <button
          type="button"
          className={css.link}
          onClick={() => { onConfirm(set.id) }}
        >{t('switchTo')}</button>}
      </li>)}
    </ul>}
    {status.switching && status.previous !== null && !busy && action.kind !== 'confirm' && <div className={css.actions}>
      <button type="button" className={css.secondary} onClick={() => { onConfirm(status.previous as string) }}>{t('rollback')}</button>
    </div>}
    {status.rejected.length > 0 && <div className={css.detail}>
      {t('rejected')}: {status.rejected.map(entry => entry.directory).join(', ')}
    </div>}
    {status.corruptLedgerLines.length > 0 && <div className={css.detail}>
      {t('corrupt')}: {status.corruptLedgerLines.join(', ')}
    </div>}
  </>
}
