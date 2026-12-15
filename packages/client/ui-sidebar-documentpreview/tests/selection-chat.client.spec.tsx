// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SelectionChat, type AskSelection } from '../src/client/SelectionChat.tsx'
import { harness } from './fixtures.client.ts'

afterEach(() => {
  cleanup()
  document.getSelection()?.removeAllRanges()
})

function openChat() {
  const askSelection = vi.fn<AskSelection>()
  const container = { current: document.createElement('div') }
  render(<>
    <div ref={container}>excerpt</div>
    <SelectionChat path="notes.md" container={container} askSelection={askSelection} t={harness().props().t} />
  </>)
  function open() {
    const range = document.createRange()
    range.selectNodeContents(container.current)
    range.getBoundingClientRect = () => new DOMRect(40, 50, 100, 20)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent(document, new Event('selectionchange'))
    fireEvent.click(screen.getByRole('button', { name: 'selection.ask' }))
    return screen.getByRole('textbox')
  }
  function send(question: string) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: question } })
    fireEvent.click(screen.getByRole('button', { name: 'selection.send' }))
  }
  return { open, send, askSelection }
}

it('sends only on request, keeps follow-ups local and aborts and forgets on close', async () => {
  const { open, send, askSelection } = openChat()
  askSelection.mockResolvedValueOnce('answer').mockImplementation(() => new Promise(() => {}))
  open()
  expect(askSelection).not.toHaveBeenCalled()
  send('first')
  await screen.findByText('answer')
  send('follow-up')
  expect(askSelection.mock.calls[1]![0]).toEqual({ selection: 'excerpt', question: 'follow-up', path: 'notes.md', includeSession: false,
    history: [{ question: 'first', answer: 'answer' }] })
  fireEvent.click(screen.getByRole('button', { name: 'selection.close' }))
  expect(askSelection.mock.calls[1]![1].aborted).toBe(true)
  open()
  expect(screen.queryByText('answer')).toBeNull()
  send('fresh')
  expect(askSelection.mock.calls[2]![0].history).toEqual([])
})

it('keeps a failed question editable and stops a retry without including it in history', async () => {
  const { open, send, askSelection } = openChat()
  askSelection.mockRejectedValueOnce(new Error('disconnected')).mockImplementation(() => new Promise(() => {}))
  const input = open() as HTMLTextAreaElement
  send('retry')
  await screen.findByRole('alert')
  expect(input.value).toBe('retry')
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(askSelection).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: 'selection.stop' }))
  expect(askSelection.mock.calls[1]![1].aborted).toBe(true)
  expect(askSelection.mock.calls[1]![0].history).toEqual([])
  expect(input.value).toBe('retry')
})

it('renders streaming Markdown in place and keeps receiving while collapsed', async () => {
  const { open, send, askSelection } = openChat()
  const result = Promise.withResolvers<string>()
  askSelection.mockImplementationOnce((_input, _signal, append) => {
    append('**partial**')
    return result.promise
  })
  open()
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('checkbox'))
  send('explain')
  expect(askSelection.mock.calls[0]![0].includeSession).toBe(true)
  expect((await screen.findByText('partial')).tagName).toBe('STRONG')
  const toggle = screen.getByRole('button', { expanded: true })
  fireEvent.click(toggle)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(askSelection.mock.calls[0]![1].aborted).toBe(false)
  result.resolve('**complete**')
  await screen.findByText('complete')
  fireEvent.click(toggle)
  expect(screen.getByText('complete').tagName).toBe('STRONG')
  expect(screen.queryByText('partial')).toBeNull()
})
