/** The terminal guide card: one click starts the default shell, the menu starts another discovered one. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular, Menu, PluginArtworkTerminal, ShortcutKeys, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TerminalShell, TerminalShellPlatform } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TerminalGuideInjected } from './face.ts'
import type {} from './locales.ts'
import css from './TerminalGuideEntry.module.css'

/** Composed props of the terminal's guide card. */
export type TerminalGuideEntryProps =
  & PropsRuntime<'sidebar.right.tab.guide.entry'>
  & PropsLocale<'sidebarTerminal'>
  & InjectFace<TerminalGuideInjected>

/** The command whose keycap the guide shows on this card. */
const NEW_TERMINAL_COMMAND = 'terminal.new'

/**
 * Render the terminal's guide card.
 *
 * The card starts the shell the Host resolved for the Session directory — a Windows shell on a Windows drive, the
 * Session's own platform otherwise — and lists every discovered shell for a deliberate choice.
 * @param props - guide entry data, shell discovery, the shortcut catalog, and translated copy.
 * @returns the entry capsule with its shell menu.
 */
export function TerminalGuideEntry({
  kind, title, description, useTabInfo, useCatalog, shells, t,
}: TerminalGuideEntryProps): ReactNode {
  const { tab } = useTabInfo()
  const [available, setAvailable] = useState<readonly TerminalShell[]>([])
  const [open, setOpen] = useState(false)
  const shortcut = useCatalog(entries => entries.find(entry => entry.id === NEW_TERMINAL_COMMAND))
  useEffect(() => {
    let live = true
    void shells().then((found) => { if (live) setAvailable(found) }, () => {
      // Discovery only feeds the choice; the default action still starts the Host's shell.
    })
    return () => { live = false }
  }, [shells])
  const openTerminal = useCallback((shellPath?: string) => {
    tab.actions.openTab('terminal', {
      replaceTab: true,
      ...shellPath === undefined ? {} : { params: { shellPath } },
    })
    tab.actions.close()
  }, [tab.actions])
  const dismissMenu = useCallback(() => { setOpen(false) }, [])
  const chooseShell = useCallback((shellPath: string) => {
    setOpen(false)
    openTerminal(shellPath)
  }, [openTerminal])
  const toggleMenu = useCallback(() => { setOpen(value => !value) }, [])
  const entries = useMemo(() => shellEntries(available, t), [available, t])
  const preferred = available[0]
  const caption = preferred === undefined ? description : t('shellDefault', { shell: preferred.name })
  return (
    <div className={css.card}>
      <button
        type="button"
        className={css.entry}
        data-sidebar-right-guide-entry={kind}
        aria-keyshortcuts={shortcut?.aria}
        onClick={() => { openTerminal() }}
      >
        <span className={css.entryIcon}><PluginArtworkTerminal size={caption === undefined ? 22 : 26} /></span>
        <span className={css.entryText}>
          <span className={css.entryTitle}>{title}</span>
          {caption !== undefined && <span className={css.entryDescription}>{caption}</span>}
        </span>
        {shortcut !== undefined && shortcut.keys.length > 0 && <ShortcutKeys keys={shortcut.keys} />}
      </button>
      {entries.length > 1 && (
        <Menu
          open={open}
          onClose={dismissMenu}
          items={entries}
          selectedId={preferred?.path}
          onSelect={chooseShell}
          align="end"
          portal
          autoFocus
          minWidthFromAnchor
          anchor={(
            <button
              type="button"
              className={css.more}
              aria-label={t('shellMenu')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggleMenu}
            >
              <IconChevronDownOutlineRegular size={14} />
            </button>
          )}
        />
      )}
    </div>
  )
}

/**
 * Group discovered shells into menu rows, the default's platform first.
 * @param shells - discovered shells, default first.
 * @param t - localized copy of the terminal namespace.
 * @returns one heading per present platform when both are present, followed by its shells.
 */
function shellEntries(
  shells: readonly TerminalShell[], t: PropsLocale<'sidebarTerminal'>['t'],
): MenuEntry[] {
  const interop = shells.some(shell => shell.platform === 'windows')
  const labels: Record<TerminalShellPlatform, string> = {
    posix: interop ? t('shellGroupWsl') : t('shellGroupLinux'),
    windows: t('shellGroupWindows'),
  }
  const first: TerminalShellPlatform = shells[0]?.platform ?? 'posix'
  const platforms: readonly TerminalShellPlatform[] = first === 'windows' ? ['windows', 'posix'] : ['posix', 'windows']
  const entries: MenuEntry[] = []
  for (const platform of platforms) {
    const group = shells.filter(shell => shell.platform === platform)
    if (group.length === 0) continue
    if (shells.length > group.length) entries.push({ type: 'label', id: `platform:${platform}`, text: labels[platform] })
    for (const shell of group) entries.push({ id: shell.path, label: shell.name })
  }
  return entries
}
