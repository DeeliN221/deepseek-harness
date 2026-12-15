/** Files presented or linked in completed answers. */
import { useCallback, useState, type ReactNode } from 'react'
import { FileTypeIcon } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { PanelFold } from './PanelFold.tsx'
import type { TurnFilesSectionProps } from './slots.ts'
import css from './TurnFilesSection.module.css'

const RECENT = 3

/**
 * List the latest turns with files and let readers reveal older groups.
 * @param props - the current view's file and navigation actions and panel copy.
 * @returns the grouped links, or nothing for a session with no files.
 */
export function TurnFilesSection({ turnFiles, dismissOverlay, t }: TurnFilesSectionProps): ReactNode {
  const [limit, setLimit] = useState(RECENT)
  const count = turnFiles?.groups.length ?? 0
  const toggle = useCallback(() => {
    setLimit(current => current >= count ? RECENT : current + 20)
  }, [count])
  if (!turnFiles?.groups.length) return null
  const { groups, open, navigate } = turnFiles
  const expanded = groups.length <= limit
  const label = expanded ? t('activity.fold.less') : t('activity.fold.more')
  return (
    <div data-turn-files="">
      {groups.slice(0, limit).map(({ turn, prompt, files }) => {
        const entries = files.map(path => ({ path, ...pathPartsOf(path) }))
        return (
          <div key={turn}>
            <div data-session-panel-row="">
              <button type="button" data-row-part="body" title={prompt} onClick={() => { navigate(turn); dismissOverlay() }}>
                <span className={css.turn}>{t('files.turn', { turn })}</span>
                <span className={css.prompt} data-row-part="content">{prompt}</span>
              </button>
            </div>
            {entries.map(({ path, name, directory }) => (
              <div key={path} data-session-panel-row="">
                <button type="button" data-row-part="body" title={path} onClick={() => { open(path); dismissOverlay() }}>
                  <span data-row-part="icon" aria-hidden="true"><FileTypeIcon path={path} size={16} /></span>
                  <bdi data-row-part="content">{name}</bdi>
                  {entries.some(other => other.path !== path && other.name === name) && (
                    <span className={css.directory}><bdi>{directory}</bdi></span>
                  )}
                </button>
              </div>
            ))}
          </div>
        )
      })}
      {groups.length > RECENT && (
        <PanelFold expanded={expanded} label={label} name={t('activity.fold.name', { label, section: t('section.files') })}
          onToggle={toggle} />
      )}
    </div>
  )
}
