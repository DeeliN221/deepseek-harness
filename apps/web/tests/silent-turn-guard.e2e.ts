/**
 * A silent goal self-check leaves no Chat rows: the turn-guard injection card,
 * its NO_REPLY reply and the Turn footer are all absent from the real Web
 * surface, while human, goal-trigger, Tool and image content stay visible.
 *
 * Seeds one recorded Session through the shipped JSONL persistence (no model
 * call, no replay fixture) and asserts the assembled Host-served page in four
 * viewport/theme groups.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, seedSession, watchConsole, type WebScaffold } from './scaffold.ts'
import { expandOwningTurnProcess, newEnglishPage, WEB_FIXTURE_TIME } from './support.ts'

const SEED_ID = 'w4-silent-turn-guard'
const FIRST_ANSWER = 'W4_FIRST_ANSWER'
const GOAL_ANSWER = 'W4_GOAL_ANSWER'
const TOOL_ECHO = 'W4_TOOL_ECHO'
const GUARD_PROMPT = 'Continue the goal. Reply with the sentinel when the answer needs no correction.'
const GUARD_SENTINEL = 'NO_REPLY'
const EVIDENCE = process.env.DSH_W4_EVIDENCE ?? tmpdir()

const USER_ID = '00000000-0000-4000-9000-000000000001'
const GUARD_ID = '00000000-0000-4000-9000-000000000002'
const GOAL_ID = '00000000-0000-4000-9000-000000000003'
const ANSWER_ID = '00000000-0000-4000-9000-000000000004'
const SENTINEL_ID = '00000000-0000-4000-9000-000000000005'
const TOOL_ANSWER_ID = '00000000-0000-4000-9000-000000000006'
const GOAL_ANSWER_ID = '00000000-0000-4000-9000-000000000007'
const TOOL_CALL_ID = 'call_w4_silent_echo'
const TOOL_RESULT_ID = '00000000-0000-4000-9000-000000000008'

function message(source: unknown, text: string, id: string): Record<string, unknown> {
  return { id, role: 'user', content: [{ type: 'text', text }], source }
}

/** Durable Session log in the current writer generation. */
function seedLog(): string {
  const at = (index: number, event: Record<string, unknown>): string =>
    JSON.stringify({ ...event, seq: index, time: WEB_FIXTURE_TIME + index })
  const user = message({ kind: 'user', rpcId: 'seed' }, 'W4_BASELINE_PROMPT', USER_ID)
  const guard = message({ kind: 'turn-guard', round: 1 }, GUARD_PROMPT, GUARD_ID)
  const goal = message({ kind: 'goal' }, 'W4_GOAL_PROMPT', GOAL_ID)
  const assistant = (content: unknown[], id: string): Record<string, unknown> => ({
    role: 'assistant',
    content,
    source: { kind: 'model', provider: 'test', model: 'test' },
    id,
  })
  return [
    JSON.stringify({
      type: 'session', version: SESSION_FORMAT_VERSION, id: '{{sessionId}}',
      createdAt: WEB_FIXTURE_TIME, cwd: '{{cwd}}/workspace', isSeeded: false, delegationDepth: 0,
    }),
    at(0, { type: 'turn/start', data: { turn: 1 } }),
    at(1, { type: 'step/start', data: { turn: 1, step: 1 } }),
    at(2, { type: 'user/message', data: user, surfaceOp: 'append' }),
    at(3, { type: 'session/title', data: { title: 'W4 silent turn', messageSeqs: [2], source: { kind: 'fallback' } } }),
    at(4, {
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 1, step: 1, stream: [], message: assistant([{ type: 'text', text: FIRST_ANSWER }], ANSWER_ID) },
    }),
    at(5, { type: 'step/end', data: { turn: 1, step: 1 } }),
    at(6, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
    // Silent self-check round: the driver's turn-guard prompt wakes the Turn
    // and the model answers the sentinel with no Tool call.
    at(7, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [guard] } }),
    at(8, { type: 'turn/start', data: { turn: 2 } }),
    at(9, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }),
    at(10, { type: 'step/start', data: { turn: 2, step: 1 } }),
    at(11, { type: 'user/message', data: guard, surfaceOp: 'append' }),
    at(12, {
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 2, step: 1, stream: [], message: assistant([{ type: 'text', text: GUARD_SENTINEL }], SENTINEL_ID) },
    }),
    at(13, { type: 'step/end', data: { turn: 2, step: 1 } }),
    at(14, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
    // Goal-woken Turn with a Tool card: its trigger, Tool card and footer stay visible.
    at(15, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [goal] } }),
    at(16, { type: 'turn/start', data: { turn: 3 } }),
    at(17, { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }),
    at(18, { type: 'step/start', data: { turn: 3, step: 1 } }),
    at(19, { type: 'user/message', data: goal, surfaceOp: 'append' }),
    at(20, {
      type: 'assistant/message', surfaceOp: 'append',
      data: {
        turn: 3, step: 1, stream: [],
        message: assistant([
          { type: 'text', text: TOOL_ECHO },
          { type: 'tool-call', id: TOOL_CALL_ID, name: 'bash', arguments: '{"command":"echo w4"}' },
        ], TOOL_ANSWER_ID),
      },
    }),
    at(21, { type: 'tool/call', data: { turn: 3, step: 1, callId: TOOL_CALL_ID, name: 'bash', arguments: '{"command":"echo w4"}' } }),
    at(22, {
      type: 'tool/result', surfaceOp: 'append',
      data: {
        turn: 3, step: 1,
        message: {
          id: TOOL_RESULT_ID, role: 'tool', toolCallId: TOOL_CALL_ID,
          content: [{ type: 'text', text: 'w4\n' }],
          source: { kind: 'tool', callId: TOOL_CALL_ID },
        },
      },
    }),
    at(23, { type: 'step/end', data: { turn: 3, step: 1 } }),
    // The reply after a Tool result opens its own step in real AgentLoop order.
    at(24, { type: 'step/start', data: { turn: 3, step: 2 } }),
    at(25, {
      type: 'assistant/message', surfaceOp: 'append',
      data: { turn: 3, step: 2, stream: [], message: assistant([{ type: 'text', text: GOAL_ANSWER }], GOAL_ANSWER_ID) },
    }),
    at(26, { type: 'step/end', data: { turn: 3, step: 2 } }),
    at(27, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }),
  ].join('\n')
}

interface GroupFacts {
  readonly width: number
  readonly theme: 'light' | 'dark'
  readonly turnTails: readonly (string | null)[]
  readonly turnProcesses: readonly (string | null)[]
  readonly toolCards: number
  readonly triggers: number
  readonly guardText: boolean
  readonly sentinelText: boolean
  readonly firstAnswer: boolean
  readonly goalAnswer: boolean
  readonly toolEcho: boolean
  readonly overflowX: boolean
  readonly innerText: string
}

async function captureGroup(page: Page, width: number, theme: 'light' | 'dark'): Promise<GroupFacts> {
  await page.setViewportSize({ width, height: 900 })
  await page.emulateMedia({ colorScheme: theme })
  await expect.poll(() => page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme')), { timeout: 10_000 })
    .toBe(theme === 'dark')
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(EVIDENCE, 'screenshots', `silent-turn-${String(width)}-${theme}.png`), animations: 'disabled' })
  const facts = await page.evaluate(() => {
    const attr = (selector: string, name: string): (string | null)[] =>
      [...document.querySelectorAll(selector)].map(node => node.getAttribute(name))
    const text = document.body.innerText
    return {
      turnTails: attr('[data-turn-tail]', 'data-turn-tail'),
      turnProcesses: attr('[data-turn-process]', 'data-turn-process'),
      toolCards: document.querySelectorAll('[data-chat-flow-kind="tool-call"]').length,
      triggers: document.querySelectorAll('[data-turn-trigger]').length,
      guardText: text.includes('Continue the goal. Reply with the sentinel'),
      sentinelText: text.includes('NO_REPLY'),
      firstAnswer: text.includes('W4_FIRST_ANSWER'),
      goalAnswer: text.includes('W4_GOAL_ANSWER'),
      toolEcho: text.includes('W4_TOOL_ECHO'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      innerText: text,
    }
  })
  return { width, theme, ...facts }
}

describe('web e2e: silent turn-guard round leaves no Chat footprint', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let console: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    await mkdir(join(EVIDENCE, 'screenshots'), { recursive: true })
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, seedLog(), SEED_ID)
    // A machine whose downloaded Chromium differs from this Playwright build
    // may point the launch at its installed binary without changing the case.
    browser = await chromium.launch(process.env.DSH_W4_CHROMIUM === undefined
      ? {}
      : { executablePath: process.env.DSH_W4_CHROMIUM })
    page = await newEnglishPage(browser)
    console = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // The first row is the seeded workspace group; its session row follows.
    await page.locator('[role="treeitem"]').first().click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 15_000 })
    await sessionRow.click()
    await page.getByText(FIRST_ANSWER, { exact: true }).waitFor({ timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('hides the guard card, sentinel reply and empty footer in all four groups', async () => {
    const facts: GroupFacts[] = []
    for (const width of [1280, 320] as const) {
      for (const theme of ['light', 'dark'] as const) {
        const group = await captureGroup(page, width, theme)
        expect(group.turnTails, `${String(width)} ${theme} Turn footers`).toHaveLength(2)
        expect(group.turnProcesses, `${String(width)} ${theme} process controls`).toHaveLength(2)
        expect(group.turnTails).not.toContain('2')
        expect(group.turnProcesses).not.toContain('2')
        expect(group.guardText, `${String(width)} ${theme} guard card`).toBe(false)
        expect(group.sentinelText, `${String(width)} ${theme} sentinel row`).toBe(false)
        expect(group.firstAnswer).toBe(true)
        expect(group.goalAnswer).toBe(true)
        expect(group.toolCards, `${String(width)} ${theme} Tool card`).toBe(1)
        expect(group.triggers, `${String(width)} ${theme} goal trigger`).toBe(1)
        expect(group.overflowX, `${String(width)} ${theme} horizontal overflow`).toBe(false)
        facts.push(group)
      }
    }
    await writeFile(join(EVIDENCE, 'page-facts.json'), `${JSON.stringify(facts, null, 2)}\n`)
    // The tool-call step's reply sits inside the folded work details, not
    // hidden by this change: the product's own disclosure must reveal it.
    const toolCard = page.locator('[data-chat-turn="3"] [data-chat-flow-kind="tool-call"]').first()
    await expandOwningTurnProcess(page, toolCard)
    await page.getByText(TOOL_ECHO, { exact: false }).first().waitFor({ timeout: 10_000 })
    await writeFile(join(EVIDENCE, 'expanded-tool-echo.txt'), await page.evaluate(() => document.body.innerText))
    expect(console.pageErrors).toEqual([])
    expect(console.warnings).toEqual([])
  }, 120_000)

  it('opens and closes the narrow drawer and the Settings entry at 320', async () => {
    await page.setViewportSize({ width: 320, height: 900 })
    await expect.poll(() => page.locator('[data-sidebar-drawer]').count(), { timeout: 10_000 }).toBe(1)
    await page.locator('[data-sidebar-opener]').click()
    const drawer = page.getByRole('dialog', { name: 'Navigation', exact: true })
    await drawer.waitFor({ timeout: 10_000 })
    expect(await drawer.locator('[role="treeitem"]').count()).toBeGreaterThan(0)
    await drawer.getByRole('button', { name: 'Settings', exact: true }).click()
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.waitFor({ timeout: 10_000 })
    expect(await settings.isVisible()).toBe(true)
    const close = settings.getByRole('button', { name: 'Close' }).last()
    await close.waitFor({ timeout: 10_000 })
    await close.click()
    await settings.waitFor({ state: 'detached', timeout: 10_000 })
    if (await drawer.isVisible()) {
      await drawer.getByRole('button', { name: 'Collapse sidebar', exact: true }).click()
      await drawer.waitFor({ state: 'detached', timeout: 10_000 })
    }
    await expect.poll(() => page.locator('[data-sidebar-drawer][data-sidebar-collapsed]').count()).toBe(1)
    expect(await page.getByRole('dialog').count()).toBe(0)
    await page.setViewportSize({ width: 1280, height: 900 })
    expect(console.pageErrors).toEqual([])
    expect(console.warnings).toEqual([])
  }, 120_000)
})
