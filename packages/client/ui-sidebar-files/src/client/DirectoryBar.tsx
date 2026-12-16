/** The Files and preview headers share directory editing and navigation. */
import clsx from 'clsx'
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react'
import { selectSessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { ContextMenuTriggerProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, Input, Menu, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import { abbreviateHomePath, isAbsoluteWorkspacePath, pathPartsOf, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { NavigatorToggleInput } from './NavigatorToggle.tsx'
import type { FilesInjected } from './face.ts'
import type { createFilesStore } from './store.ts'
import css from './FilesBody.module.css'

/** The preview address and its file context menu. */
export interface DirectoryBarInput extends NavigatorToggleInput {
  readonly file: string
  readonly pathTrigger: ContextMenuTriggerProps
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    /** Editable directory in a preview header, with the file menu while closed. */
    'sidebar.files.address': {
      scope: 'session'
      props: DirectoryBarInput
      store: ReturnType<typeof createFilesStore>
      locale: 'sidebarFiles'
      inject: Pick<FilesInjected, 'navigate'> & { hooks: Pick<FilesInjected['hooks'], 'home'> }
    }
  }
}

/**
 * Preserve drive and share roots when stepping up from a file or folder.
 * @param path - absolute file or directory name.
 * @returns its containing directory, or nothing at a root.
 */
export function containingDirectory(path: string): string | undefined {
  if (!isAbsoluteWorkspacePath(path) || /^(?:[A-Za-z]:[/\\]?|[/\\]{2}[^/\\]+[/\\][^/\\]+[/\\]?)$/.test(path)) return undefined
  const { directory } = pathPartsOf(path)
  if (!directory) return undefined
  return directory.length === 1 || /^[A-Za-z]:[/\\]$/.test(directory) ? directory : directory.slice(0, -1)
}

type BarProps = Pick<FactoryComponentPropsOf<'sidebar.files.address'>,
  'useTabInfo' | 'sessionId' | 'useSessions' | 'useHome' | 'useStore' | 'navigate' | 't' | 'useContextMenu'>
  & Partial<Pick<FactoryComponentPropsOf<'sidebar.files.address'>, 'file' | 'pathTrigger'>>

/**
 * Show the preview path until the pane opens a directory.
 * @param props - the pane and its directory navigation controls.
 * @returns the header address and available directory choices.
 */
export function DirectoryBar(props: BarProps): ReactNode {
  const { useTabInfo, sessionId, useSessions, useHome, useStore, navigate, t, useContextMenu, file, pathTrigger } = props
  const { panel } = useTabInfo()
  const { getTriggerProps } = useContextMenu()
  const home = useHome(value => value)
  const cwd = useSessions(sessions => selectSessionDirectory(sessions, sessionId))
  const state = useStore(store => store.byPane[panel.id])
  const open = file === undefined || state?.open === true
  const directory = (open ? state?.directory : containingDirectory(resolveWorkspacePath(cwd, file))) ?? cwd ?? ''
  const display = abbreviateHomePath(open ? directory : file, home)
  const [menu, setMenu] = useState(false)
  const [pathDraft, setPathDraft] = useState<string>()
  const submitted = useRef(false)
  useEffect(() => {
    if (!submitted.current || state?.navigating) return
    submitted.current = false
    if (!state?.navigationFailure) setPathDraft(undefined)
  }, [state?.navigating, state?.navigationFailure])
  const restorePathFocus = useRef(false)
  const pathButtonDrawn = useCallback((button: HTMLButtonElement | null) => {
    if (button !== null && restorePathFocus.current) {
      restorePathFocus.current = false
      button.focus()
    }
  }, [])
  const pathInputDrawn = useCallback((input: HTMLInputElement | null) => {
    if (input !== null) {
      input.focus()
      input.select()
    }
  }, [])
  const changePath = useCallback((event: ChangeEvent<HTMLInputElement>) => { setPathDraft(event.target.value) }, [])
  const blurPath = useCallback(() => { setPathDraft(undefined) }, [])
  const keyPath = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) {
      if (event.key === 'Enter') event.preventDefault()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      restorePathFocus.current = true
      setPathDraft(undefined)
    }
  }, [])
  const closeMenu = useCallback(() => { setMenu(false) }, [])
  const go = useCallback((path: string): void => {
    setMenu(false)
    if (!state?.navigating) navigate(panel.id, path, file !== undefined)
  }, [navigate, state?.navigating, panel.id, file])
  if (cwd === undefined) return <PathLabel path={display} data-textpreview-path {...pathTrigger} />
  const trigger = open ? getTriggerProps({ kind: 'directory', value: { sessionId, path: directory } }) : pathTrigger
  const level = state?.tree?.root === directory ? state.tree.levels[directory] : undefined
  const choices: string[] = []
  let parent = level?.kind === 'ready' ? level.level.parentPath : containingDirectory(directory)
  const atHome = (path: string): boolean => {
    if (!home) return false
    if (/^(?:[A-Za-z]:|[\\/]{2})/.test(home)) {
      const key = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
      return key(path) === key(home)
    }
    return path.replace(/\/+$/, '') === home.replace(/\/+$/, '')
  }
  if (!atHome(directory)) {
    while (parent && parent !== directory) {
      choices.push(parent)
      if (atHome(parent)) break
      parent = containingDirectory(parent)
    }
  }
  return <>
    <form className={css.path} onSubmit={(event) => {
      event.preventDefault()
      const path = pathDraft?.trim()
      if (path && !state?.navigating) {
        submitted.current = true
        go(path)
      }
    }}>
      {pathDraft === undefined ? (
        <button ref={pathButtonDrawn} type="button" className={css.pathButton} aria-label={t('path.edit')}
          onClick={() => { setPathDraft(directory) }}
          {...trigger}>
          <PathLabel path={display} data-files-path={file === undefined || open ? true : undefined}
            data-textpreview-path={file === undefined ? undefined : true} />
        </button>
      ) : (
        <>
          <Input ref={pathInputDrawn} className={clsx(css.pathInput)} aria-label={t('path.label')} data-files-path-input
            value={pathDraft} readOnly={state?.navigating} aria-busy={state?.navigating}
            autoComplete="off" spellCheck={false}
            onChange={changePath} onBlur={blurPath} onKeyDown={keyPath} />
          {pathDraft.trim() && <button type="submit" className={css.tool} aria-label={t('path.go')}
            disabled={state?.navigating} onMouseDown={(event) => { event.preventDefault() }}>
            <IconChevronRightOutlineRegular />
          </button>}
        </>
      )}
    </form>
    {pathDraft === undefined && choices.length > 0 && <Menu open={menu} portal autoFocus dense align="end" onClose={closeMenu}
      items={choices.map(path => ({ id: path, label: <PathLabel path={abbreviateHomePath(path, home)} /> }))} onSelect={go}
      anchor={<button type="button" className={css.tool} aria-label={t('path.go')} aria-haspopup="menu"
        aria-expanded={menu} disabled={state?.navigating} data-files-folders onClick={() => { setMenu(!menu) }}>
        <IconChevronDownOutlineRegular />
      </button>} />}
  </>
}
