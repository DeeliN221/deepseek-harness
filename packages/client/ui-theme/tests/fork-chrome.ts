/**
 * Fork-owned client chrome, keyed by repo-relative suffix.
 *
 * The design-system guards in this directory assume the upstream feature
 * corpus: feature sheets color through aliases, guard `:hover` behind
 * `(hover: hover)`, ring focus through `--dsw-focus-ring-color`, keep neutral
 * borders at 0.5px, and rebind the scrollbar pair on elevated surfaces. The
 * fork's own chrome predates those guards and deliberately does not follow
 * them — the sidebar navigation ships a fixed icon palette and animated hover
 * states, the file path bar and the document source editor draw their own
 * 1px controls and label-colored rings, and the boot notice paints before
 * ui-theme loads. Each sheet below was checked against the 841f76d3 rebase:
 * every one is either absent upstream or diverges from it on purpose, so the
 * fork behavior is what these guards have to leave alone.
 *
 * Keep this list as the single vocabulary for "fork chrome, out of the
 * upstream design-system scope"; the per-sheet rationale says why.
 */
export const FORK_CHROME_SHEETS: Record<string, string> = {
  'packages/client/ui-sidebar/src/client/sidebar-nav.css': 'fork sidebar navigation geometry, hover states and fixed palette',
  'packages/client/ui-sidebar/src/client/nav-icons.module.css': 'fork sidebar icon palette and hover animations',
  'packages/client/ui-sidebar-files/src/client/FilesBody.module.css': 'fork file path bar controls',
  'packages/client/ui-sidebar-documentpreview/src/client/TextPreview.module.css': 'fork document source editor',
  'packages/client/ui-agent-team/src/client/TeamModeToggle.module.css': 'fork agent-team toggle row ring',
  'packages/client/ui-conversation/src/client/skeleton/AsyncDispatchControl.module.css': 'fork async-dispatch toggle ring',
  'packages/client/web/src/boot-notice.module.css': 'boot notice paints before ui-theme loads',
}

/**
 * Whether a stylesheet is fork chrome and therefore outside the upstream
 * design-system guards.
 * @param file - absolute or repo-relative stylesheet path.
 * @returns true when the path ends with a {@link FORK_CHROME_SHEETS} entry.
 */
export function isForkChromeSheet(file: string): boolean {
  return Object.keys(FORK_CHROME_SHEETS).some(suffix => file.endsWith(suffix))
}
