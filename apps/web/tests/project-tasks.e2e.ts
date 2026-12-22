/** Project dispatch across Workspaces, the parent's task list and the first reply. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { acknowledgeReloadConnectionLoss, launchWebScaffold, watchConsole } from './scaffold.ts'
import { newEnglishPage, saveFailureShot, sessionPanelToggle, showSessionPanel } from './support.ts'

const PROVIDER = 'web-test-projects'
const TITLE = 'Review export settings'
const PROMPT = 'Check the export format in the target project.'
const REPLY = 'The export format is CSV.'
const ACK = 'The project report arrived.'

/** Hold the user turn open for dispatch and the child turn open for the running-state checks. */
class ProjectModel extends LlmAdapter {
  readonly parentGate = Promise.withResolvers<undefined>()
  readonly childGate = Promise.withResolvers<undefined>()
  readonly parentRequests: GenerateOptions[] = []
  childRequest: GenerateOptions | undefined

  constructor(private readonly parentId: SessionId) { super() }

  override listModels(provider: string) {
    return Promise.resolve([{ provider, id: 'local', name: 'Local' }])
  }

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 128_000 } })
  }

  override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    const parent = request.sessionId === this.parentId
    if (parent) this.parentRequests.push(request)
    else this.childRequest = request
    const { signal } = request
    if (!signal) throw new Error('No turn signal')
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const abort = (): void => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      await Promise.race([(parent ? this.parentGate : this.childGate).promise, aborted.promise])
    } finally {
      signal.removeEventListener('abort', abort)
    }
    const text = parent ? (this.parentRequests.length === 1 ? 'Review started.' : ACK) : REPLY
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('shows a running project task on desktop and mobile, reports to the parent and reopens the target after reload', async () => {
  const scaffold = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./project-tasks.overlay.yml', import.meta.url)),
  })
  onTestFinished(() => scaffold.close())
  const { ctx, workspaceCwd } = scaffold
  const source = await ctx.workspaceRegistry.create(workspaceCwd)
  const directory = join(workspaceCwd, 'exports')
  await mkdir(directory)
  const target = await ctx.workspaceRegistry.create(directory)
  expect(target.id).not.toBe(source.id)
  const { sessionId } = await ctx.sessionController.create({ workspaceId: source.id })
  const parent = ctx.agents.get(sessionId)
  if (!parent) throw new Error('Missing project caller')
  const model = new ProjectModel(sessionId)
  onTestFinished(() => {
    model.parentGate.resolve(undefined)
    model.childGate.resolve(undefined)
  })
  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], model), 'project task Web test model')
  parent.model.select({ provider: PROVIDER, model: 'local' })
  parent.session.append('sandbox/mode', { mode: 'read-only' })
  await ctx.sessionController.rename({ sessionId, title: 'Prepare release' })
  parent.followup(createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate a review to the exports project.' }],
  }))
  await expect.poll(() => model.parentRequests.length, { timeout: 15_000 }).toBe(1)

  const tools = model.parentRequests[0]?.tools?.map(tool => tool.name)
  expect(tools).toContain('dispatch_project')
  expect(tools).not.toContain('session_send_message')
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const tripwire = watchConsole(page)
  onTestFailed(() => saveFailureShot(page, 'web-e2e-project-tasks'))
  await page.addInitScript((id) => {
    if (!localStorage.getItem('dsh.sessions.current')) {
      localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
    }
  }, sessionId)
  const selected = () => page.evaluate(() => {
    const current = JSON.parse(localStorage.getItem('dsh.sessions.current') ?? '{}') as { sessionId?: string }
    return current.sessionId
  })
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const panel = await showSessionPanel(page)
  const tasks = panel.getByRole('region', { name: 'Tasks', exact: true })
  expect(await tasks.count()).toBe(0)
  const batch = await ctx.tools.execute({
    agent: parent, signal: new AbortController().signal,
    calls: [{
      type: 'tool-call', name: 'dispatch_project', id: ToolCallId('project-review'),
      arguments: JSON.stringify({ title: TITLE, cwd: target.path, prompt: PROMPT }),
    }],
  })
  const result = batch.results[0]?.result
  expect(result, JSON.stringify(result?.content)).toMatchObject({
    isError: false,
    value: { status: 'accepted', parentSessionId: sessionId, cwd: target.path, title: TITLE },
  })
  const [id] = target.sessionIds
  if (!id) throw new Error('No task in the target Workspace')
  expect(result?.value).toMatchObject({ sessionId: id })
  expect(source.sessionIds).toEqual([sessionId])
  const child = ctx.agents.get(id)
  if (!child) throw new Error('No live project task')
  expect(child.session.header).toMatchObject({ origin: 'task', parentSession: sessionId, cwd: target.path })
  model.parentGate.resolve(undefined)
  await parent.whenIdle()
  await expect.poll(() => model.childRequest?.sessionId, { timeout: 15_000 }).toBe(id)
  expect(JSON.stringify(model.childRequest?.messages)).toContain(PROMPT)
  const running = tasks.getByRole('button', { name: `${TITLE} Running`, exact: true })
  await running.waitFor()
  expect(await running.getAttribute('data-task-session-id')).toBe(id)
  expect(await tasks.innerText()).not.toContain(PROMPT)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('[data-session-panel="docked"]').waitFor({ state: 'detached' })
  await showSessionPanel(page)
  expect(await panel.getAttribute('data-session-panel')).toBe('overlay')
  await running.waitFor()
  expect(await running.evaluate((button) => {
    const rect = button.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
  })).toBe(true)
  const steerToggle = tasks.getByRole('button', { name: `Steer ${TITLE}`, exact: true })
  await steerToggle.click()
  const steerInput = tasks.getByRole('textbox', { name: `Steering instruction for ${TITLE}`, exact: true })
  await steerInput.waitFor()
  expect(await steerInput.evaluate((input) => {
    const rect = input.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
  })).toBe(true)
  await steerInput.press('Escape')
  await expect.poll(async () => tasks.getByRole('textbox').count()).toBe(0)
  model.childGate.resolve(undefined)
  await child.whenIdle()
  await expect.poll(() => model.parentRequests.length, { timeout: 15_000 }).toBe(2)
  await parent.whenIdle()
  expect(JSON.stringify(model.parentRequests[1]?.messages)).toContain(REPLY)
  const reports = (await parent.session.readEvents()).flatMap(event => event.type === 'user/message'
    && event.data.source.kind === 'agent-message' ? [event.data] : [])
  expect(reports).toMatchObject([{ source: { senderSessionId: id, form: 'relay' } }])
  const report = reports[0]?.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  expect(report?.[0]).toContain(`Project session ${id} reported completed.`)
  expect(report?.[1]).toContain(REPLY)
  const done = tasks.getByRole('button', { name: `${TITLE} Done Last report: turn 1 · Completed`, exact: true })
  await done.waitFor()
  const warningStart = tripwire.warnings.length
  await page.reload({ waitUntil: 'load' })
  acknowledgeReloadConnectionLoss(tripwire, warningStart)
  await page.getByText(ACK, { exact: true }).waitFor()
  expect(await selected()).toBe(sessionId)
  await showSessionPanel(page)
  expect(await done.getAttribute('data-task-session-id')).toBe(id)
  await ctx.workspaceRegistry.archiveSession(id)
  const archived = tasks.getByRole('button', { name: `${TITLE} Archived`, exact: true })
  await archived.waitFor()
  expect(await archived.isDisabled()).toBe(true)
  await archived.evaluate((button: HTMLButtonElement) => button.click())
  expect(await selected()).toBe(sessionId)
  await ctx.workspaceRegistry.unarchiveSession(id)
  await done.click()
  await expect.poll(selected).toBe(id)
  await page.getByText(REPLY, { exact: true }).waitFor()
  expect(await sessionPanelToggle(page).getAttribute('aria-expanded')).toBe('false')
  await showSessionPanel(page)
  await panel.locator('[data-session-panel-project]').getByText('exports', { exact: true }).waitFor()
  expect(await tasks.count()).toBe(0)
  expect(tripwire.pageErrors).toEqual([])
  expect(tripwire.warnings).toEqual([])
})
