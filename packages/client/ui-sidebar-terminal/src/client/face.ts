/** Injected terminal commands and keyed observable state. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { TerminalShell, WebTerminalId } from '@deepseek-ai/dsh-api-terminal-controller/types'
import type { TerminalView, TerminalViewState } from '@deepseek-ai/dsh-api-terminal-controller/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** The terminal's React-free model is resolved by sidebar occurrence. */
export interface TerminalInjected {
  /** @param key - sidebar occurrence key. @returns its terminal commands. */
  readonly view: (key: string) => TerminalView
  readonly keyedHooks: { readonly terminal: (key: string) => HostObservable<TerminalViewState> }
}

/** The guide card's shell discovery and the catalog its shortcut keycap comes from. */
export interface TerminalGuideInjected {
  /** @returns the shells a new terminal can start in this Session, its default first. */
  readonly shells: () => Promise<readonly TerminalShell[]>
  readonly hooks: { readonly catalog: ObservableSnapshot<readonly ShortcutCatalogEntry[]> }
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** An existing Host terminal selected from the Session terminal list, or the shell a new terminal starts in. */
    terminal: { terminalId?: WebTerminalId; shellPath?: string }
  }
}
