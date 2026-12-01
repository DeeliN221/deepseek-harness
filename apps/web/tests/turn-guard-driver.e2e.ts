/**
 * Keyless assembled-Web evidence for the REAL turn-end self-check driver: the
 * goal-round-driver (mounted by the shipped composition) queues its
 * `turn-guard` follow-up after a human turn, and the assembled Chat must hide
 * that injection, a sentinel-only guard reply and an empty guard Turn footer
 * while keeping the guard round that declared `turn_status(done)` (its Tool
 * card) visible.
 *
 * The model is a deterministic in-test LlmAdapter — NOT a real provider round;
 * only the driver, the Host, persistence, the built client and the page are
 * real. The adapter asserts the driver's own `<turn_guard>` prompt and
 * `turn_status` tool reached the request.
 */
import { chromium, type Browser, type Page } from 'playwright'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, readPersistedEvents, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, writeComposerDraft } from './support.ts'

const PROVIDER = 'w4-turn-guard-driver-test'
const MODEL = 'w4-guard-script'
const PROMPT = 'W4_DRIVER_HUMAN_PROMPT'
const HUMAN_REPLY = 'W4_DRIVER_FIRST_ANSWER'
const SENTINEL = 'NO_REPLY'
const GUARD_TOOL_ID = 'call_w4_guard_done'
const EVIDENCE = process.env.DSH_W4_EVIDENCE ?? process.cwd()

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** Scripted model: human reply, silent guard sentinel, then a `turn_status(done)` guard round. */
class GuardScriptAdapter extends LlmAdapter {
  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: `${provider}/${MODEL}` }]
  }

  readonly requests: GenerateOptions[] = []

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const step = this.requests.length
    if (step === 1) {
      yield* textChunks(HUMAN_REPLY)
      return
    }
    if (step === 2) {
      // Guard round 1: the sentinel alone, no Tool call, so the driver asks again.
      yield* textChunks(SENTINEL)
      return
    }
    if (step === 3) {
      // Guard round 2: declare done, which stops the self-check after this Turn.
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta', index: 0, id: ToolCallId(GUARD_TOOL_ID), name: 'turn_status',
        argumentsDelta: '{"status":"done"}',
      }
      yield {
        type: 'block-end', index: 0,
        block: { type: 'tool-call', id: ToolCallId(GUARD_TOOL_ID), name: 'turn_status', arguments: '{"status":"done"}' },
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    // Request after the Tool result: the sentinel again, with no further Tool call.
    yield* textChunks(SENTINEL)
  }
}

function guardMessages(events: readonly SessionEvent[]): { round: number }[] {
  const rounds: { round: number }[] = []
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const source = event.data.source as { kind?: unknown; round?: unknown }
    if (source.kind !== 'turn-guard' || typeof source.round !== 'number') continue
    rounds.push({ round: source.round })
  }
  return rounds
}

function requestPrompt(options: GenerateOptions): string {
  return JSON.stringify(options.messages)
}

describe('web e2e: the real self-check driver emits a hidden turn-guard round', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let console: ReturnType<typeof watchConsole>
  const adapter = new GuardScriptAdapter()

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    scaffold.ctx.effect(
      () => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter),
      'w4 turn-guard driver adapter',
    )
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
    browser = await chromium.launch(process.env.DSH_W4_CHROMIUM === undefined
      ? {}
      : { executablePath: process.env.DSH_W4_CHROMIUM })
    page = await newEnglishPage(browser)
    console = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('hides the driver injection and the silent guard Turn while keeping the done round', async () => {
    const input = page.locator('[data-composer-input]').first()
    const firstTurn = scaffold.whenTurnSettled(120_000)
    await writeComposerDraft(page, input, PROMPT)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const sessionId = await firstTurn

    const deadline = Date.now() + 120_000
    let persisted: readonly SessionEvent[] = []
    for (;;) {
      persisted = await readPersistedEvents(scaffold, sessionId)
      const guards = guardMessages(persisted)
      const ends = persisted.filter(event => event.type === 'turn/end')
      const declared = persisted.some(event => event.type === 'tool/call' && event.data.name === 'turn_status')
      if (guards.length >= 2 && ends.length >= 3 && declared) break
      if (Date.now() > deadline) {
        throw new Error(`driver did not settle: guards=${String(guards.length)} ends=${String(ends.length)} declared=${String(declared)}`)
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }

    // The driver's own prompt and tool reached the guard requests (not a fixture).
    expect(guardMessages(persisted).map(guard => guard.round)).toEqual([1, 2])
    expect(adapter.requests.length).toBeGreaterThanOrEqual(4)
    expect(requestPrompt(adapter.requests[1]!)).toContain('<turn_guard>')
    expect(adapter.requests[1]!.tools?.map(tool => tool.name)).toContain('turn_status')

    const guardTurn = persisted.find(event => event.type === 'turn/end' && event.data.turn === 2)
    expect(guardTurn).toBeDefined()

    await expect.poll(() => page.locator('[data-turn-tail]').count(), { timeout: 20_000 }).toBe(2)
    const facts = await page.evaluate(() => {
      const attr = (selector: string, name: string): (string | null)[] =>
        [...document.querySelectorAll(selector)].map(node => node.getAttribute(name))
      const text = document.body.innerText
      return {
        tails: attr('[data-turn-tail]', 'data-turn-tail'),
        processes: attr('[data-turn-process]', 'data-turn-process'),
        triggers: document.querySelectorAll('[data-turn-trigger]').length,
        toolCards: document.querySelectorAll('[data-chat-flow-kind="tool-call"]').length,
        guardPrompt: text.includes('<turn_guard>') || text.includes('任务自检'),
        sentinel: text.includes('NO_REPLY'),
        firstAnswer: text.includes('W4_DRIVER_FIRST_ANSWER'),
        text,
      }
    })
    expect(facts.tails).toEqual(['1', '3'])
    expect(facts.processes).toEqual(['1', '3'])
    expect(facts.tails).not.toContain('2')
    expect(facts.triggers).toBe(0)
    expect(facts.toolCards).toBe(1)
    expect(facts.guardPrompt).toBe(false)
    expect(facts.sentinel).toBe(false)
    expect(facts.firstAnswer).toBe(true)

    await page.screenshot({ path: join(EVIDENCE, 'driver-turn-guard-page.png'), animations: 'disabled' })
    await writeFile(join(EVIDENCE, 'driver-turn-guard-facts.json'), `${JSON.stringify({
      sessionId,
      requests: adapter.requests.length,
      guardRounds: guardMessages(persisted).map(guard => guard.round),
      turnEnds: persisted.filter(event => event.type === 'turn/end').map(event => event.type === 'turn/end' && event.data.turn),
      facts,
    }, null, 2)}\n`)
    expect(console.pageErrors).toEqual([])
    expect(console.warnings).toEqual([])
  }, 240_000)
})
