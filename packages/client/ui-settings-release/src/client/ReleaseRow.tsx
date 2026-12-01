/** Settings row listing this device's release position and recent sets. */
import { useEffect, useState } from 'react'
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
}

/** Reading states the row renders. */
type ReadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly status: ReleaseStatusView }
  | { readonly kind: 'failed' }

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
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch('api/release/status', { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`status ${String(response.status)}`)
        const status = await response.json() as ReleaseStatusView
        if (!cancelled) setState({ kind: 'ready', status })
      } catch {
        if (!cancelled) setState({ kind: 'failed' })
      }
    })()
    return () => { cancelled = true }
  }, [])

  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('title')}</div>
      <div className={css.description}>{t('description')}</div>
      {state.kind === 'loading' && <div className={css.detail}>{t('loading')}</div>}
      {state.kind === 'failed' && <div className={css.detail}>{t('failed')}</div>}
      {state.kind === 'ready' && <Ready t={t} status={state.status} />}
    </div>
  </div>
}

/**
 * Render the position once it is known.
 * @param props - localized copy and the reported status.
 * @returns the position, the listings, and any anomalies.
 */
function Ready({ t, status }: { readonly t: PropsLocale<'settings.release'>['t']; readonly status: ReleaseStatusView }) {
  const current = status.sets.find(set => set.id === status.current)
  return <>
    <div className={css.detail}>
      {t('current')}: {current === undefined ? t('none') : `${current.version} · ${current.id}`}
    </div>
    <div className={css.detail}>
      {t('previous')}: {status.previous ?? t('none')}
    </div>
    {status.sets.length > 0 && <ul className={css.list}>
      {status.sets.slice(0, 5).map(set => <li key={set.id} className={css.detail}>
        {set.version} · {set.verifiedAt === null ? t('unverified') : t('verified')}
      </li>)}
    </ul>}
    {status.rejected.length > 0 && <div className={css.detail}>
      {t('rejected')}: {status.rejected.map(entry => entry.directory).join(', ')}
    </div>}
    {status.corruptLedgerLines.length > 0 && <div className={css.detail}>
      {t('corrupt')}: {status.corruptLedgerLines.join(', ')}
    </div>}
  </>
}
