// @vitest-environment jsdom
/** Owner directory navigation retains the existing sidebar and Session file addressing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent } from '@testing-library/react'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { mountBody, mountNavigator, PANE, ROOT, SESSION } from './mount.client.tsx'
import { answer, searchesSettled } from './search-fixture.client.ts'
import { zh } from '../src/client/locales.ts'
import type { DirLevel } from '../src/client/store.ts'

const level = (absolutePath: string, parentPath: string): DirLevel => ({
  absolutePath, parentPath, entries: [{ name: 'note.txt', type: 'file', size: 4 }], truncated: false,
})
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn() })
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})
async function mounted() {
  const h = mountBody()
  await act(() => h.script.watches.ready(ROOT))
  await act(() => h.script.settle({ ok: true, value: level(ROOT, '/work') }))
  return h
}
function submit(h: Awaited<ReturnType<typeof mounted>>, path: string) {
  fireEvent.click(h.view.getByRole('button', { name: zh['path.edit'] }))
  const input = h.view.getByRole('textbox', { name: zh['path.label'] })
  fireEvent.change(input, { target: { value: path } })
  fireEvent.submit(input.closest('form')!)
}
describe('owner directory navigation', () => {
  it.each([
    ['/home/me/code/app', '/home/me/code', '/home/me', ['~/code', '~']],
    ['/home/me', '/home', '/home/me', []],
    ['/home/me-other/app', '/home/me-other', '/home/me', ['/home/me-other', '/home', '/']],
    ['/', '/', '/home/me', []],
    ['C:\\Users\\Me\\app', 'C:\\Users\\Me', 'c:/users/me/', ['C:\\Users\\Me']],
    ['\\\\server\\share\\Me\\app', '\\\\server\\share\\Me', '//SERVER/share/me', ['\\\\server\\share\\Me']],
  ] as const)('offers only ancestors up to home or the root from %s', async (cwd, parent, home, expected) => {
    const h = mountBody(cwd, { home })
    await act(() => h.script.watches.ready(cwd))
    await act(() => h.script.settle({ ok: true, value: {
      ...level(cwd, parent), entries: [{ name: 'src', type: 'directory' }],
    } }))
    const toggle = h.view.queryByRole('button', { name: zh['path.go'] })
    if (!expected.length) {
      expect(toggle).toBeNull()
      return
    }
    fireEvent.click(toggle!)
    expect(h.view.getAllByRole('menuitem').map(item => item.textContent)).toEqual(expected)
  })
  it('edits and opens absolute directories from abbreviated labels', async () => {
    const home = '/home/me'
    const cwd = `${home}/code`
    const h = mountBody(cwd, { home })
    await act(() => h.script.watches.ready(cwd))
    await act(() => h.script.settle({ ok: true, value: level(cwd, home) }))
    const edit = h.view.getByRole('button', { name: zh['path.edit'] })
    expect(edit.textContent).toBe('~/code')
    fireEvent.click(edit)
    const input = h.view.getByRole('textbox', { name: zh['path.label'] })
    expect(input.getAttribute('value')).toBe(cwd)
    fireEvent.keyDown(input, { key: 'Escape' })
    fireEvent.click(h.view.getByRole('button', { name: zh['path.go'] }))
    fireEvent.click(h.view.getByRole('menuitem', { name: '~' }))
    expect(h.script.outstanding()).toEqual([home])
  })
  it('opens the Host parent and keeps external file addresses absolute', async () => {
    const h = await mounted()
    const parent = h.view.getByRole('button', { name: zh['path.parent'] })
    expect(parent.textContent).toBe('')
    expect(parent.querySelector('svg')).not.toBeNull()
    expect(h.view.queryByRole('textbox', { name: zh['path.label'] })).toBeNull()
    expect(h.view.getByRole('button', { name: zh['path.go'] }).getAttribute('aria-haspopup')).toBe('menu')
    fireEvent.click(parent)
    expect(parent.hasAttribute('disabled')).toBe(true)
    expect(h.script.outstanding()).toEqual(['/work'])
    expect(h.view.container.querySelector('[data-files-root]')?.getAttribute('data-files-root')).toBe(ROOT)
    await act(() => h.script.settle({ ok: true, value: level('/work', '/') }))
    await act(() => h.script.watches.ready('/work'))
    await act(() => h.script.settle({ ok: true, value: level('/work', '/') }))
    expect(h.view.container.querySelector('[data-files-page] [data-files-path]')?.textContent).toBe('/work')
    fireEvent.click(h.view.getByRole('button', { name: 'note.txt' }))
    expect(h.tabActions.openResource).toHaveBeenCalledWith(sessionFileAddress(SESSION, '/work/note.txt'), { paneId: PANE })
  })
  it('edits the header path to return to a child after going up', async () => {
    const h = await mounted()
    fireEvent.click(h.view.getByRole('button', { name: zh['path.parent'] }))
    await act(() => h.script.settle({ ok: true, value: level('/work', '/') }))
    await act(() => h.script.watches.ready('/work'))
    await act(() => h.script.settle({ ok: true, value: level('/work', '/') }))
    submit(h, ROOT)
    const input = h.view.getByRole('textbox', { name: zh['path.label'] }) as HTMLInputElement
    expect(input.readOnly).toBe(true)
    expect(h.script.outstanding()).toEqual([ROOT])
    fireEvent.submit(input.closest('form')!)
    expect(h.script.outstanding()).toEqual([ROOT])
    await act(() => h.script.settle({ ok: true, value: level(ROOT, '/work') }))
    await act(() => h.script.watches.ready(ROOT, 1))
    await act(() => h.script.settle({ ok: true, value: level(ROOT, '/work') }))
    expect(h.view.queryByRole('textbox', { name: zh['path.label'] })).toBeNull()
    expect(h.view.container.querySelector('[data-files-page] [data-files-path]')?.textContent).toBe(ROOT)
    expect(h.view.getByRole('button', { name: zh['path.go'] }).getAttribute('aria-haspopup')).toBe('menu')
  })
  it('selects the current path and cancels edits with Escape or blur', async () => {
    const h = await mounted()
    fireEvent.click(h.view.getByRole('button', { name: zh['path.edit'] }))
    const input = h.view.getByRole('textbox', { name: zh['path.label'] }) as HTMLInputElement
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, ROOT.length])
    fireEvent.change(input, { target: { value: '/unused' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(document.activeElement).toBe(h.view.getByRole('button', { name: zh['path.edit'] }))
    expect(h.script.outstanding()).toEqual([])
    fireEvent.click(h.view.getByRole('button', { name: zh['path.edit'] }))
    const next = h.view.getByRole('textbox', { name: zh['path.label'] }) as HTMLInputElement
    expect(next.value).toBe(ROOT)
    fireEvent.change(next, { target: { value: '/also-unused' } })
    fireEvent.blur(next)
    expect(h.view.queryByRole('textbox', { name: zh['path.label'] })).toBeNull()
    expect(h.script.outstanding()).toEqual([])
  })
  it('does not submit an empty path or composition confirmation', async () => {
    const h = await mounted()
    fireEvent.click(h.view.getByRole('button', { name: zh['path.edit'] }))
    const input = h.view.getByRole('textbox', { name: zh['path.label'] })
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.submit(input.closest('form')!)
    expect(h.script.outstanding()).toEqual([])
    fireEvent.change(input, { target: { value: '/tmp' } })
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(false)
    expect(h.script.outstanding()).toEqual([])
  })
  it('hides the menu at home even before opening the preview tree', () => {
    const file = `${ROOT}/note.txt`
    const h = mountNavigator(sessionFileAddress(SESSION, file), { home: ROOT }, ROOT, undefined, file)
    expect(h.view.getByRole('button', { name: zh['path.edit'] }).textContent).toBe('~/note.txt')
    expect(h.view.queryByRole('button', { name: zh['path.go'] })).toBeNull()
  })
  it('opens at the preview file, changes directories and locates the file again on reopen', async () => {
    const file = '/outside/notes/note.txt'
    const h = mountNavigator(sessionFileAddress(SESSION, '/outside/notes/./note.txt'), {}, ROOT, undefined, file)
    const click = (name: string) => fireEvent.click(h.view.getByRole('button', { name }))
    click(zh['navigator.show'])
    await act(() => h.script.watches.ready('/outside/notes'))
    await act(() => h.script.settle({ ok: true, value: level('/outside/notes', '/outside') }))
    expect(h.view.container.querySelector('[aria-current]')?.textContent).toContain('note.txt')
    click(zh['path.go'])
    fireEvent.click(h.view.getAllByRole('menuitem')[0]!)
    expect(h.script.outstanding()).toEqual(['/outside'])
    await act(() => h.script.settle({ ok: true, value: level('/outside', '/') }))
    await act(() => h.script.watches.ready('/outside'))
    await act(() => h.script.settle({ ok: true, value: level('/outside', '/') }))
    click(zh['navigator.hide'])
    click(zh['navigator.show'])
    await act(() => h.script.watches.ready('/outside/notes', 1))
    expect(h.script.outstanding()).toEqual(['/outside/notes'])
  })
  it('keeps parent navigation beside the search field while previewing a file', async () => {
    const h = mountNavigator(sessionFileAddress(SESSION, `${ROOT}/note.txt`))
    fireEvent.click(h.view.getByRole('button', { name: zh['navigator.show'] }))
    expect(h.view.queryByRole('button', { name: zh['path.parent'] })).toBeNull()
    await act(() => h.script.watches.ready(ROOT))
    await act(() => h.script.settle({ ok: true, value: level(ROOT, '/work') }))
    const parent = h.view.getByRole('button', { name: zh['path.parent'] })
    expect(parent.hasAttribute('disabled')).toBe(false)
    expect(parent.textContent).toBe('')
    expect(h.view.queryByRole('textbox', { name: zh['path.label'] })).toBeNull()
    fireEvent.click(parent)
    expect(h.script.outstanding()).toEqual(['/work'])
    expect(parent.hasAttribute('disabled')).toBe(true)
  })
  it('accepts canonical absolute directories and hides parent at the filesystem root', async () => {
    const h = await mounted()
    submit(h, '/tmp/../')
    await act(() => h.script.settle({ ok: true, value: level('/', '/') }))
    await act(() => h.script.watches.ready('/'))
    await act(() => h.script.settle({ ok: true, value: level('/', '/') }))
    expect(h.view.queryByRole('button', { name: zh['path.parent'] })).toBeNull()
    expect(h.view.container.querySelector('[data-files-root]')?.getAttribute('data-files-root')).toBe('/')
  })
  it('keeps the current tree and reports a refused directory', async () => {
    const h = await mounted()
    submit(h, '/missing')
    await act(() => h.script.settle({ ok: false, error: new RemoteError('workspace-file/not-found', 'missing directory', { path: '/missing' }) }))
    expect(h.view.getByRole('alert').textContent).toBe(zh['error.notFound'])
    const input = h.view.getByRole('textbox', { name: zh['path.label'] }) as HTMLInputElement
    expect(input.value).toBe('/missing')
    expect(input.readOnly).toBe(false)
    expect(h.view.container.querySelector('[data-files-root]')?.getAttribute('data-files-root')).toBe(ROOT)
    expect(h.view.getByRole('button', { name: 'note.txt' })).toBeTruthy()
  })
  it.each(['/tmp', '/work'])('keeps workspace search results and file identity after browsing %s', async (directory) => {
    const h = await mounted()
    submit(h, directory)
    await act(() => h.script.settle({ ok: true, value: level(directory, '/') }))
    await act(() => h.script.watches.ready(directory))
    await act(() => h.script.settle({ ok: true, value: level(directory, '/') }))
    h.searches.answerWith(answer(['note.txt', 'src/report.txt']))
    await act(async () => {
      h.face.setQuery(PANE, ROOT, 'txt')
      await searchesSettled()
    })
    const results = h.view.container.querySelector('[data-files-view="search"]')!
    expect([...results.querySelectorAll('[data-files-entry]')].map(row => row.getAttribute('data-files-path')))
      .toEqual([`${ROOT}/src`, `${ROOT}/src/report.txt`, `${ROOT}/note.txt`])
    fireEvent.click(h.view.getByRole('button', { name: 'report.txt' }))
    expect(h.tabActions.openResource).toHaveBeenCalledWith(sessionFileAddress(SESSION, 'src/report.txt'), { paneId: PANE })

    // The browsed directory contains a same-named file, but it is not the search match.
    h.placement.contentId = sessionFileAddress(SESSION, `${directory}/note.txt`)
    h.rerender()
    expect(results.querySelector('[aria-current]')).toBeNull()
    h.placement.contentId = sessionFileAddress(SESSION, 'note.txt')
    h.rerender()
    expect(results.querySelector('[aria-current]')?.closest('[data-files-entry]')?.getAttribute('data-files-path'))
      .toBe(`${ROOT}/note.txt`)
  })
  it('ignores an older navigation after a newer request is accepted', async () => {
    const h = await mounted()
    act(() => { h.face.navigate(PANE, '/old'); h.face.navigate(PANE, '/new') })
    await act(() => h.script.settleLatest({ ok: true, value: level('/new', '/') }))
    await act(() => h.script.settle({ ok: true, value: level('/old', '/') }))
    expect(h.instance.getSnapshot().byPane[PANE]?.directory).toBe('/new')
  })
})
