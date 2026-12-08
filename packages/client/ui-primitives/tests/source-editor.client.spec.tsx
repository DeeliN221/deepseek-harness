// @vitest-environment jsdom
/**
 * What the source surface paints and what it reports: one numbered row per
 * displayed line, the shared token colors, the banner's language and save
 * state, the plain fallback above the size caps, and the textarea it edits
 * through.
 *
 * jsdom lays nothing out, so these specs assert the rendered structure and the
 * values the surface passes on, never geometry. Alignment between the painted
 * layer and the textarea is a browser fact, covered by the web scenario.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { SourceEditor } from '../src/client/SourceEditor.tsx'
import type { SourceEditorProps } from '../src/client/SourceEditor.tsx'

afterEach(cleanup)

const labels = { codeLabel: 'Plain text', wrapLabel: 'Turn on line wrap', unwrapLabel: 'Turn off line wrap' }

function props(overrides: Partial<SourceEditorProps> = {}): SourceEditorProps {
  return {
    value: 'const answer: number = 42\n',
    language: 'typescript',
    wrap: true,
    readOnly: false,
    label: 'File source',
    labels,
    status: 'No unsaved changes',
    onChange: () => undefined,
    ...overrides,
  }
}

/** Rendered source rows, in document order. */
function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-source-editor-line]'))
}

describe('SourceEditor', () => {
  it('paints one numbered row per displayed line, including the line a trailing newline opens', async () => {
    const view = render(<SourceEditor {...props({ value: 'alpha\nbeta\n' })} />)
    await waitFor(() => { expect(rows(view.container)).toHaveLength(3) })
    expect(rows(view.container).map(row => row.textContent)).toEqual(['1alpha', '2beta', '3'])
    expect(view.container.querySelector('pre')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('colors the source with the shared token theme', async () => {
    const view = render(<SourceEditor {...props()} />)
    await waitFor(() => {
      expect(view.container.querySelector('[data-source-editor-line] span[style*="--shiki"]')).not.toBeNull()
    })
  })

  it('shows the language and the owner status in its banner', () => {
    const view = render(<SourceEditor {...props()} />)
    expect(view.getByText('typescript')).toBeTruthy()
    expect(view.getByRole('status').textContent).toBe('No unsaved changes')
  })

  it('falls back to the owner language label when the language is unknown', () => {
    const view = render(<SourceEditor {...props({ language: undefined })} />)
    expect(view.getByText('Plain text')).toBeTruthy()
  })

  it('reports the replacement text and reflects the read-only state', () => {
    const onChange = vi.fn()
    const view = render(<SourceEditor {...props({ onChange })} />)
    const input = view.getByRole('textbox', { name: 'File source' }) as HTMLTextAreaElement
    expect(input.readOnly).toBe(false)
    fireEvent.change(input, { target: { value: 'next' } })
    expect(onChange).toHaveBeenCalledWith('next')
    view.rerender(<SourceEditor {...props({ onChange, readOnly: true })} />)
    expect((view.getByRole('textbox', { name: 'File source' }) as HTMLTextAreaElement).readOnly).toBe(true)
  })

  it('wraps or preserves source columns through the textarea wrap mode', () => {
    const view = render(<SourceEditor {...props()} />)
    expect(view.getByRole('textbox').getAttribute('wrap')).toBe('soft')
    view.rerender(<SourceEditor {...props({ wrap: false })} />)
    expect(view.getByRole('textbox').getAttribute('wrap')).toBe('off')
  })

  it('offers the wrapping action only when the owner provides one', () => {
    const onWrap = vi.fn()
    const view = render(<SourceEditor {...props({ onWrap })} />)
    fireEvent.click(view.getByRole('button', { name: labels.wrapLabel }))
    expect(onWrap).toHaveBeenCalledTimes(1)
    view.rerender(<SourceEditor {...props()} />)
    expect(view.queryByRole('button', { name: labels.wrapLabel })).toBeNull()
  })

  it('points the editing element at the owner message', () => {
    const view = render(<><p id="failure">failed</p><SourceEditor {...props({ describedBy: 'failure' })} /></>)
    expect(view.getByRole('textbox').getAttribute('aria-describedby')).toBe('failure')
  })

  it('drops the painted layer for a source above the line cap', () => {
    const value = Array.from({ length: 5_001 }, () => 'line').join('\n')
    const view = render(<SourceEditor {...props({ value })} />)
    expect(view.container.querySelector('[data-source-editor]')?.getAttribute('data-source-editor')).toBe('plain')
    expect(view.container.querySelector('pre')).toBeNull()
    expect((view.getByRole('textbox') as HTMLTextAreaElement).value).toBe(value)
  })

  it('drops the painted layer for a source above the size cap', () => {
    const value = 'x'.repeat(800_001)
    const view = render(<SourceEditor {...props({ value })} />)
    expect(view.container.querySelector('[data-source-editor]')?.getAttribute('data-source-editor')).toBe('plain')
    expect(view.container.querySelector('pre')).toBeNull()
  })
})
