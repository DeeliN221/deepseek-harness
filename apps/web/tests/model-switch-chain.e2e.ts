// Web e2e scenario: one linear model-switch chain renders as one continuous
// conversation. Two live Sessions share one sidebar row; opening the older
// segment from a saved selection resolves the head, keeps both segments on one
// timeline, and binds the composer draft to the head only. Zero model calls.
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const TITLE = 'Chain conversation'
const ROOT_MARKER = 'CHAIN_ROOT_MESSAGE'
const HEAD_MARKER = 'CHAIN_HEAD_MESSAGE'

function appendTurn(agent: NonNullable<ReturnType<WebScaffold['ctx']['agents']['get']>>, marker: string): void {
  const session = agent.session
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: marker }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: `${marker}_REPLY` }],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

describe('web e2e: model-switch chain conversation', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let rootId: SessionId
  let headId: SessionId

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    rootId = brandString<SessionId>((await scaffold.ctx.sessionController.create({ workspaceId: workspace.id })).sessionId)
    const root = scaffold.ctx.agents.get(rootId)
    if (root === undefined) throw new Error('created root Session is not live')
    appendTurn(root, ROOT_MARKER)
    // A seeded relay carries the root history as its inherited prefix; the
    // dedicated record marks the model switch while the chain view folds the
    // inherited copy and the inherited-history marker.
    headId = brandString<SessionId>((await scaffold.ctx.sessionController.fork({ sessionId: rootId })).sessionId)
    const head = scaffold.ctx.agents.get(headId)
    if (head === undefined) throw new Error('forked head Session is not live')
    const appendRecord: unknown = Reflect.get(head.session, 'appendPluginRecord')
    if (typeof appendRecord !== 'function') throw new Error('live Session cannot record a relay link')
    Reflect.apply(appendRecord as (...args: unknown[]) => unknown, head.session, [
      'plugin:acp/relay', { sourceSessionId: rootId },
    ])
    appendTurn(head, HEAD_MARKER)
    await scaffold.ctx.sessionController.rename({ sessionId: rootId, title: TITLE })
    await scaffold.ctx.sessionController.rename({ sessionId: headId, title: TITLE })

    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    // A deep link to the older segment must land on the same chain.
    await page.addInitScript((id) => {
      localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
    }, rootId)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens the chain from its older segment with one timeline, one row, and head-bound input', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-model-switch-chain'))
    await page.locator(`[data-relay-chain-head="${headId}"]`).waitFor({ timeout: 20_000 })
    await expect.poll(() => page.locator('[data-chain-segment]').count(), { timeout: 10_000 }).toBe(2)
    expect(await page.locator('[data-chain-segment]').evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-chain-segment')))).toEqual([rootId, headId])
    expect(await page.locator('[data-chain-segment]').evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-chain-role')))).toEqual(['history', 'head'])
    await page.getByText(ROOT_MARKER, { exact: true }).waitFor({ timeout: 10_000 })
    await page.getByText(HEAD_MARKER, { exact: true }).waitFor({ timeout: 10_000 })
    expect(await page.getByText(ROOT_MARKER, { exact: true }).count()).toBe(1)
    expect(await page.getByText(HEAD_MARKER, { exact: true }).count()).toBe(1)
    expect(await page.locator('[data-chain-boundary]').count()).toBe(1)
    expect(await page.locator('[data-chain-boundary]').textContent()).toContain(TITLE)
    expect(await page.locator('[data-chat-flow-kind="inherited-history"]').count()).toBe(0)
    expect(await page.getByRole('treeitem').filter({ hasText: TITLE }).count()).toBe(1)
    expect(await page.locator('[data-composer-input]').count()).toBe(1)

    // Typing belongs to the chain head's Session store, not the older segment.
    const composer = page.locator('[data-composer-input][contenteditable="true"]').last()
    await writeComposerDraft(page, composer, 'HEAD_CHAIN_DRAFT')
    await expect.poll(() => page.evaluate(id => localStorage.getItem(`dsh.conversation.${id}`) ?? '', headId), {
      timeout: 10_000,
    }).toContain('HEAD_CHAIN_DRAFT')
    expect(await page.evaluate(id => localStorage.getItem(`dsh.conversation.${id}`) ?? '', rootId))
      .not.toContain('HEAD_CHAIN_DRAFT')

    // Reload keeps the same chain and the head selection.
    await page.reload({ waitUntil: 'load' })
    await page.locator(`[data-relay-chain-head="${headId}"]`).waitFor({ timeout: 20_000 })
    expect(await page.locator('[data-chain-segment]').count()).toBe(2)
    expect(await page.evaluate(() => localStorage.getItem('dsh.sessions.current')))
      .toBe(JSON.stringify({ sessionId: headId }))
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)
})
