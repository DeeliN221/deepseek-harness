/**
 * Which global panels the logo row carries, and on which side of the Plugins
 * launcher each one sits.
 *
 * The logo row draws, left to right: the lead entries, the Plugins launcher,
 * then the scrollable strip (`nav.dshsn-tools`) and the collapse toggle. The
 * lead group is the resident, never-scrolling half; the strip is the half that
 * gives way first when the column narrows, so only the high-frequency entries
 * belong in front of the Plugins launcher (2026-11-30 user requirement: 成就
 * and 上下文洞察 both go to the left of the Plugins tab).
 */

/**
 * Panels rendered as resident buttons in the logo row, ahead of the Plugins
 * launcher. 上下文洞察 is the "look at this session's context" entry and stays
 * in reach even when the strip behind the Plugins launcher has to scroll.
 */
export const LEAD_PANEL_IDS: readonly string[] = ['dsh-context']

/**
 * Panels rendered in the scrollable strip after the Plugins launcher, in the
 * order the registry reports them. `favorites` is the `dsh-favorites`
 * plugin's panel (kept replies plus the style profile injected into new
 * conversations). Achievements is NOT here: it is not a panel but a parked
 * footer action, so the shell draws it from the seat.
 */
export const REST_PANEL_IDS: readonly string[] = ['dsh-task-center', 'task-board', 'favorites']

/** One registered sidebar panel; the shell only needs its identity. */
export interface ToolPanelEntry {
  /** Panel id, matching the `sidebar.panellist` list key. */
  id: string
}

/**
 * Split the registered panels into the lead group and the strip.
 * @param panels - registered panels, in the registry's row order.
 * @returns the lead entries (ahead of the Plugins launcher) and the strip
 * entries (behind it), both keeping the registry order; every other panel is
 * dropped so the logo row never renders a launcher the shell has no seat for.
 */
export function splitToolPanels<T extends ToolPanelEntry>(
  panels: readonly T[],
): { lead: T[]; rest: T[] } {
  const lead: T[] = []
  const rest: T[] = []
  for (const panel of panels) {
    if (LEAD_PANEL_IDS.includes(panel.id)) lead.push(panel)
    else if (REST_PANEL_IDS.includes(panel.id)) rest.push(panel)
  }
  return { lead, rest }
}
