/** Selection questions use an isolated model call and return completed text only. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { expect, it, onTestFinished, vi } from 'vitest'
import { DocumentPreview } from '../src/index.ts'

const input = { selection: 'A passage', question: 'Why?', history: [{ question: 'Which?', answer: 'The first.' }] }
const route = { provider: 'test', model: 'reader', fast: true }
const agent = { model: { current: () => route } } as Agent
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const text: StreamChunk = { type: 'text-delta', index: 1, text: ' Answer ' }

function reader(chunks: StreamChunk[]) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const stream = vi.fn(async function* (_options: GenerateOptions) { yield* chunks })
  const prepareCall = vi.fn(async () => ({ config: route, stream }))
  Object.defineProperty(ctx, 'llm', { value: { prepareCall } })
  const service = new DocumentPreview(ctx)
  return { service, prepareCall, stream, controller: new AbortController() }
}

it('sends only the selected text, question and local exchanges to the selected model', async () => {
  const { service, prepareCall, stream, controller: { signal } } = reader([
    { type: 'reasoning-delta', index: 0, text: 'private' }, text, stop,
  ])
  const extra = { ...input, path: '/private', history: [{ ...input.history[0]!, extra: 'hidden' }] }
  expect(await service.askSelection(agent, extra, signal)).toBe('Answer')
  expect(prepareCall).toHaveBeenCalledWith(route, signal)
  const { system, ...options } = stream.mock.calls[0]![0]
  expect(system).toContain('quoted context')
  expect(options).toEqual({
    ...route, signal, purpose: 'document-selection',
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(input) }] }],
  })
})

it('rejects empty, malformed and oversized input before preparing a call', async () => {
  const { service, prepareCall, controller: { signal } } = reader([])
  for (const patch of [
    { question: ' ' }, { selection: '' }, { selection: 'x'.repeat(16_001) }, { question: 'x'.repeat(2001) },
    { history: Array(7).fill(input.history[0]) }, { history: [{ question: 'q', answer: 'x'.repeat(8001) }] },
  ]) {
    await expect(service.askSelection(agent, { ...input, ...patch }, signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  }
  expect(prepareCall).not.toHaveBeenCalled()
})

it('preserves cancellation before dispatch and during preparation', async () => {
  const { service, prepareCall, stream, controller } = reader([text, stop])
  const pending = service.askSelection(agent, input, controller.signal)
  controller.abort()
  await expect(pending).rejects.toBe(controller.signal.reason)
  await expect(service.askSelection(agent, input, controller.signal)).rejects.toBe(controller.signal.reason)
  expect(prepareCall).toHaveBeenCalledTimes(1)
  expect(stream).not.toHaveBeenCalled()
})

it('keeps provider diagnostics off the wire and rejects missing or incomplete answers', async () => {
  const { service, prepareCall, controller: { signal } } = reader([text, { type: 'finish', reason: { kind: 'max-tokens' } }])
  prepareCall.mockRejectedValueOnce(new Error('sensitive'))
  await expect(service.askSelection(agent, input, signal)).rejects.toMatchObject({
    code: 'document-preview/unavailable', message: 'The model request failed.', details: {},
  })
  await expect(service.askSelection(agent, input, signal)).rejects.toMatchObject({ code: 'document-preview/unavailable' })
  await expect(reader([stop]).service.askSelection(agent, input, signal)).rejects.toMatchObject({ code: 'document-preview/unavailable' })
})
