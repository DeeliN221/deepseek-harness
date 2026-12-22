/**
 * Where each global panel is reachable from.
 *
 * The logo row draws the brand/settings seat, the optional resident entries
 * (`nav.dshsn-tools` strip) and the collapse toggle. Panels in
 * SETTINGS_PANEL_IDS are not drawn in the sidebar at all: they are listed in
 * the Settings dialog's Pages section instead, so the header stays down to the
 * settings gear and the collapse toggle.
 */

/**
 * Panels rendered as resident buttons in the logo row, ahead of the scrollable
 * strip. Empty: no panel launcher stays in the header.
 */
export const LEAD_PANEL_IDS: readonly string[] = []

/**
 * Panels rendered in the scrollable strip in the order the registry reports
 * them. `schedules` is the native Automation tasks page, restored here for a
 * trial alongside the task-center panels. `super-agent` is the installed
 * Router/Worker plugin panel.
 */
export const REST_PANEL_IDS: readonly string[] = ['dsh-task-center', 'task-board', 'schedules', 'super-agent']

/**
 * Panels reachable from the Settings dialog's Pages section instead of the
 * sidebar header: 上下文洞察 and the 收藏夹 page. The Settings section renders
 * them with their registered icons and labels, and opens the matching main
 * panel.
 */
export const SETTINGS_PANEL_IDS: readonly string[] = ['dsh-context', 'favorites']

/** One registered sidebar panel; the shell only needs its identity. */
export interface ToolPanelEntry {
  /** Panel id, matching the `sidebar.panellist` list key. */
  id: string
}

/**
 * Split the registered panels into the lead group and the strip.
 * @param panels - registered panels, in the registry's row order.
 * @returns the lead entries and the strip entries, both keeping the registry
 * order; every other panel is dropped so the logo row never renders a launcher
 * the shell has no seat for.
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
