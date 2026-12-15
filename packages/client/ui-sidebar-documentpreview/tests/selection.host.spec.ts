/** Selection answers keep optional excerpts, provisional output and completed text separate. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm/types'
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

function scoped(events: object[] = [], inheritedEventCount = 0) {
  const readEvents = vi.fn(async () => events)
  const session = { id: 'current', seq: 300, inheritedEventCount, readEvents }
  const owner = Object.defineProperty({ ...agent }, 'session', { value: session }) as Agent
  return { owner, readEvents }
}

function lookup(args: object, name = 'read_context'): StreamChunk[] {
  return [
    { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: 'lookup' as ToolCallId, arguments: JSON.stringify(args) } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

it('never promotes a disconnected text prefix to a completed answer', async () => {
  const { service, controller: { signal } } = reader([text])
  const frames = service.streamSelection(scoped().owner, input, signal)[Symbol.asyncIterator]()
  expect((await frames.next()).value).toEqual({ delta: ' Answer ' })
  await expect(frames.next()).rejects.toMatchObject({ code: 'document-preview/unavailable' })
})

it('limits session excerpts to the latest eight short messages since the fork', async () => {
  const { owner, readEvents } = scoped(Array.from({ length: 9 }, (_, i) => ({
    type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${i}${'x'.repeat(1500)}` }] },
  })), 270)
  const { service, stream, controller: { signal } } = reader([text, stop])
  stream.mockImplementationOnce(async function* () { yield* lookup({ source: 'session' }) })
  await collect(service.streamSelection(owner, { ...input, includeSession: true, nearby: 'unused' }, signal))
  expect(readEvents).toHaveBeenCalledExactlyOnceWith(270, 300)
  const session = Array.from({ length: 8 }, (_, i) => ({ role: 'user', text: `${i + 1}${'x'.repeat(1498)}…` }))
  expect(stream.mock.calls[1]![0].messages[0]!.content).toEqual([
    { type: 'text', text: JSON.stringify({ ...input, sessionId: 'current', context: { session } }) },
  ])
})

async function collect<T>(frames: AsyncIterable<T>) {
  const result: T[] = []
  for await (const frame of frames) result.push(frame)
  return result
}

it('streams only visible deltas, then replaces them with the complete answer without eagerly reading context', async () => {
  const { owner, readEvents } = scoped()
  const { service, stream, controller: { signal } } = reader([
    { type: 'reasoning-delta', index: 0, text: 'private' }, text,
    { type: 'block-end', index: 1, block: { type: 'text', text: 'Final' } }, stop,
  ])
  const payload = { ...input, includeSession: true, sessionId: 'spoof', path: 'book.md', nearby: 'extra' }
  const frames = service.streamSelection(owner, payload, signal)[Symbol.asyncIterator]()
  expect(await frames.next()).toEqual({ done: false, value: { delta: ' Answer ' } })
  expect(await frames.next()).toEqual({ done: false, value: { answer: 'Final' } })
  expect((await frames.next()).done).toBe(true)
  expect(readEvents).not.toHaveBeenCalled()
  expect(stream.mock.calls[0]![0].messages[0]!.content).toEqual([
    { type: 'text', text: JSON.stringify({ ...input, path: 'book.md', sessionId: 'current' }) },
  ])
})

it('shares only requested nearby text and authorized visible excerpts, with no further tools', async () => {
  const content = [{ type: 'text', text: 'visible' }, { type: 'reasoning', text: 'hidden' }]
  const user = (kind: string) => ({ type: 'user/message', data: { role: 'user', source: { kind }, content } })
  const assistant = (interrupted: boolean) => ({ type: 'assistant/message', data: { interrupted, message: { role: 'assistant', content } } })
  const { owner, readEvents } = scoped([user('user'), user('notice'), assistant(false), assistant(true), { type: 'tool/result' }])
  const { service, stream, controller: { signal } } = reader([text, stop])
  stream.mockImplementationOnce(async function* () { yield* lookup({ source: 'both' }) })
  const payload = { ...input, nearby: 'additional excerpt', includeSession: true }
  expect(await collect(service.streamSelection(owner, payload, signal))).toEqual([{ delta: ' Answer ' }, { answer: 'Answer' }])
  expect(readEvents).toHaveBeenCalledExactlyOnceWith(44, 300)
  expect(stream).toHaveBeenCalledTimes(2)
  const next = stream.mock.calls[1]![0]
  expect(next.tools).toBeUndefined()
  expect(next.messages[0]!.content).toEqual([{ type: 'text', text: JSON.stringify({
    ...input, sessionId: 'current', context: { nearby: payload.nearby, session: [{ role: 'user', text: 'visible' }, { role: 'assistant', text: 'visible' }] },
  }) }])
})

it('rejects unauthorized, redirected and repeated lookups without reading arbitrary sessions or files', async () => {
  const { owner, readEvents } = scoped()
  for (const chunks of [lookup({ source: 'session' }), lookup({ source: 'both' }), lookup({ source: 'nearby', path: '/other' }),
    lookup({ source: 'nearby' }, 'read_file'), lookup({ source: 'nearby' })]) {
    const { service, stream, controller: { signal } } = reader(chunks)
    await expect(collect(service.streamSelection(owner, { ...input, nearby: 'allowed' }, signal))).rejects.toMatchObject({ code: 'document-preview/unavailable' })
    expect(stream.mock.calls.length).toBeLessThanOrEqual(2)
  }
  expect(readEvents).not.toHaveBeenCalled()
})

it('rejects excess context before dispatch and stops a cancelled stream before reading context', async () => {
  const { owner, readEvents } = scoped()
  const { service, prepareCall, controller } = reader([text, ...lookup({ source: 'session' })])
  const { signal } = controller
  await expect(collect(service.streamSelection(owner, { ...input, nearby: 'x'.repeat(12_001) }, signal))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  expect(prepareCall).not.toHaveBeenCalled()
  const frames = service.streamSelection(owner, { ...input, includeSession: true }, signal)[Symbol.asyncIterator]()
  await frames.next()
  controller.abort()
  await expect(frames.next()).rejects.toBe(signal.reason)
  expect(readEvents).not.toHaveBeenCalled()
})
