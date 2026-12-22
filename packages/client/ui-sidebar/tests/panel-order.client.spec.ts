/** 侧栏 logo 行：注册面板按「常驻入口 / 工具行 / 设置页入口」拆分。 */
import { describe, expect, it } from 'vitest'
import {
  LEAD_PANEL_IDS, REST_PANEL_IDS, SETTINGS_PANEL_IDS, splitToolPanels,
} from '../src/client/panel-order.ts'

describe('sidebar panel order', () => {
  it('keeps the settings pages out of the logo row and restores the native automation panel', () => {
    const { lead, rest } = splitToolPanels([
      { id: 'dsh-task-center' }, { id: 'task-board' }, { id: 'schedules' }, { id: 'dsh-context' }, { id: 'favorites' },
    ])
    expect(lead).toEqual([])
    expect(rest.map(panel => panel.id)).toEqual(['dsh-task-center', 'task-board', 'schedules'])
  })

  it('drops every panel the logo row has no seat for', () => {
    // Bot Team is a second-row view tab, not a launcher; unknown ids have no seat.
    const { lead, rest } = splitToolPanels([{ id: 'bot-team' }, { id: 'sidebar-notes' }])
    expect(lead).toEqual([])
    expect(rest).toEqual([])
  })

  it('gives the installed Super-agent panel a sidebar launcher', () => {
    const { lead, rest } = splitToolPanels([{ id: 'super-agent' }])
    expect(lead).toEqual([])
    expect(rest.map(panel => panel.id)).toEqual(['super-agent'])
  })

  it('keeps the registry order inside the strip', () => {
    const { lead, rest } = splitToolPanels([
      { id: 'task-board' }, { id: 'dsh-context' }, { id: 'dsh-task-center' },
    ])
    expect(lead).toEqual([])
    expect(rest.map(panel => panel.id)).toEqual(['task-board', 'dsh-task-center'])
  })

  it('keeps the three groups disjoint and the settings gear out of all', () => {
    expect(LEAD_PANEL_IDS).toEqual([])
    expect(REST_PANEL_IDS.filter(id => SETTINGS_PANEL_IDS.includes(id))).toEqual([])
    expect(REST_PANEL_IDS).toContain('schedules')
    expect(SETTINGS_PANEL_IDS).toEqual(['dsh-context', 'favorites'])
    expect([...LEAD_PANEL_IDS, ...REST_PANEL_IDS, ...SETTINGS_PANEL_IDS]).not.toContain('settings')
  })
})
