/** 侧栏 logo 行：注册面板按「插件 tab 左侧的常驻入口 / 其后的工具行」拆分。 */
import { describe, expect, it } from 'vitest'
import { LEAD_PANEL_IDS, REST_PANEL_IDS, splitToolPanels } from '../src/client/panel-order.ts'

describe('sidebar panel order', () => {
  it('keeps the resident entries out of the strip', () => {
    const { lead, rest } = splitToolPanels([
      { id: 'dsh-task-center' }, { id: 'task-board' }, { id: 'dsh-context' }, { id: 'favorites' },
    ])
    expect(lead.map(panel => panel.id)).toEqual(['dsh-context'])
    expect(rest.map(panel => panel.id)).toEqual(['dsh-task-center', 'task-board', 'favorites'])
  })

  it('drops every panel the logo row has no seat for', () => {
    // Bot Team is a second-row view tab, not a launcher; unknown ids have no seat.
    const { lead, rest } = splitToolPanels([{ id: 'bot-team' }, { id: 'sidebar-notes' }])
    expect(lead).toEqual([])
    expect(rest).toEqual([])
  })

  it('keeps the registry order inside each group', () => {
    const { lead, rest } = splitToolPanels([
      { id: 'task-board' }, { id: 'dsh-context' }, { id: 'dsh-task-center' },
    ])
    expect(lead.map(panel => panel.id)).toEqual(['dsh-context'])
    expect(rest.map(panel => panel.id)).toEqual(['task-board', 'dsh-task-center'])
  })

  it('keeps the two groups disjoint and the settings gear out of both', () => {
    expect(LEAD_PANEL_IDS.filter(id => REST_PANEL_IDS.includes(id))).toEqual([])
    expect([...LEAD_PANEL_IDS, ...REST_PANEL_IDS]).toEqual(['dsh-context', 'dsh-task-center', 'task-board', 'favorites'])
    // 设置是 parked 的座位代理，不是面板：它由座位占用快照驱动，不进这里。
    expect([...LEAD_PANEL_IDS, ...REST_PANEL_IDS]).not.toContain('settings')
  })
})
