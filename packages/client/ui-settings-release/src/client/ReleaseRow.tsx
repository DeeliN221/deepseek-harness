/** Settings row listing this device's release position, its sets, and the switch actions. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { decidePoll } from './switch-poll.ts'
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
  readonly pendingError: string | null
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
  | { readonly kind: 'timeout' }
  | { readonly kind: 'stalled' }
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
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const inFlight = useRef(false)
  const dead = useRef(false)

  const read = useCallback(async (): Promise<ReleaseStatusView | null> => {
    try {
      const response = await fetch('api/release/status', { headers: { accept: 'application/json' } })
      if (!response.ok) return null
      return await response.json() as ReleaseStatusView
    } catch {
      return null
    }
  }, [])

  const stopPolling = useCallback((): void => {
    if (timer.current !== undefined) clearInterval(timer.current)
    timer.current = undefined
    inFlight.current = false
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

  useEffect(() => () => {
    dead.current = true
    stopPolling()
  }, [stopPolling])

  /**
   * Ask the host to switch, then keep asking it where it is while it restarts.
   *
   * The poll starts before the answer on purpose: the restart can cut the answer
   * off, and the switch is already underway by then. What the panel refuses to do
   * before the answer is conclude that nothing happened — see `decidePoll`.
   * @param target - set identity to switch to.
   */
  const request = useCallback((target: string): void => {
    const startedAt = Date.now()
    let accepted = false
    let sawPending = false
    stopPolling()
    setAction({ kind: 'waiting', target })
    timer.current = setInterval(() => {
      if (inFlight.current) return
      inFlight.current = true
      void (async () => {
        try {
          const status = await read()
          if (dead.current) return
          if (status !== null) {
            setState({ kind: 'ready', status })
            sawPending = sawPending || status.pending !== null
          }
          const decision = decidePoll({
            status,
            target,
            accepted,
            sawPending,
            elapsedMs: Date.now() - startedAt,
            waitMs: WAIT_MS,
          })
          if (decision === 'wait') return
          stopPolling()
          if (decision === 'done') setAction({ kind: 'done', target })
          else if (decision === 'not-taken') setAction({ kind: 'not-taken', target })
          else if (decision === 'stalled') setAction({ kind: 'stalled' })
          else setAction({ kind: 'timeout' })
        } finally {
          inFlight.current = false
        }
      })()
    }, POLL_MS)
    void (async () => {
      try {
        const response = await fetch('api/release/switch', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ targetSetId: target }),
        })
        if (dead.current) return
        if (response.ok) {
          accepted = true
          return
        }
        stopPolling()
        setAction({ kind: 'refused', message: await refusalOf(response) })
      } catch {
        // The restart closes this connection before the answer arrives; the
        // switch is underway, and the poll is what decides how it ended.
        accepted = true
      }
    })()
  }, [read, stopPolling])

  const confirmSwitch = useCallback((target: string): void => { setAction({ kind: 'confirm', target }) }, [])
  const cancelSwitch = useCallback((): void => { setAction({ kind: 'idle' }) }, [])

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
        onConfirm={confirmSwitch}
        onSwitch={request}
        onCancel={cancelSwitch}
      />}
    </div>
  </div>
}

/**
 * Read a refusal without assuming its body is JSON.
 *
 * A proxy or a half-written route can answer with plain text, and a parse error
 * here would be mistaken for the restart closing the connection, which is why
 * the body is read once and parsed defensively.
 * @param response - the non-ok answer.
 * @returns the message the route sent, or the status line.
 */
async function refusalOf(response: Response): Promise<string> {
  const fallback = `HTTP ${String(response.status)}`
  let text: string
  try {
    text = await response.text()
  } catch {
    return fallback
  }
  try {
    const body = JSON.parse(text) as { error?: { message?: string } }
    return body.error?.message ?? fallback
  } catch {
    return text.trim() === '' ? fallback : text.trim().slice(0, 200)
  }
}

/**
 * Order the sets a reader is most likely to want first.
 *
 * `discoverSets` lists by directory name, which puts the newest set last and a
 * truncated list can hide it; the running set and the rollback target therefore
 * move to the front and the rest follow in the order the route reported.
 * @param sets - listings from the status route.
 * @param current - set identity the device runs now.
 * @param previous - set a one-step rollback would return to.
 * @returns the reordered listings.
 */
function orderedSets(sets: readonly SetListing[], current: string | null, previous: string | null): readonly SetListing[] {
  const rank = (set: SetListing): number => set.id === current ? 0 : set.id === previous ? 1 : 2
  return [...sets].sort((left, right) => rank(left) - rank(right))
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
  const phase = status.pending === null
    ? ''
    : status.pending.phase === 'judge' ? t('phaseJudge') : t('phaseRollback')
  return <>
    <div className={css.detail}>
      {t('current')}: {current === undefined ? t('none') : `${current.version} · ${current.id}`}
    </div>
    <div className={css.detail}>
      {t('previous')}: {status.previous ?? t('none')}
    </div>
    {!status.switching && <div className={css.detail}>{t('readOnly')}</div>}
    {status.pending !== null && <div className={css.detail}>
      {t('pending')}: {status.pending.targetSetId} · {phase}
    </div>}
    {status.pendingError !== null && <div className={css.detail}>
      {t('pendingUnreadable')}: {status.pendingError}
    </div>}
    <div role="status" aria-live="polite">
      {action.kind === 'waiting' && <div className={css.detail}>{t('queued')}</div>}
      {action.kind === 'done' && <div className={css.detail}>{t('done')}</div>}
      {action.kind === 'not-taken' && <div className={css.detail}>{t('didNotTake')}</div>}
      {action.kind === 'timeout' && <div className={css.detail}>{t('timedOut')}</div>}
      {action.kind === 'stalled' && <div className={css.detail}>{t('stalled')}</div>}
      {action.kind === 'refused' && <div className={css.detail}>{t('refused')}: {action.message}</div>}
    </div>
    {action.kind === 'confirm' && <div className={css.confirm}>
      <div className={css.detail}>{t('confirmRestart')}</div>
      <div className={css.actions}>
        <button type="button" className={css.primary} onClick={() => { onSwitch(action.target) }}>{t('confirm')}</button>
        <button type="button" className={css.secondary} onClick={onCancel}>{t('cancel')}</button>
      </div>
    </div>}
    {status.sets.length > 0 && <ul className={css.list}>
      {orderedSets(status.sets, status.current, status.previous).map(set => <li key={set.id} className={css.detail}>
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
