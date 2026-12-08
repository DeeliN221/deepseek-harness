/**
 * Editable source surface: a code banner, then the source with its line-number
 * gutter, rendered by ONE textarea over a painted, token-colored layer.
 *
 * The textarea remains the only editable element, so native selection, IME,
 * undo, accessibility, and caret behavior are unchanged. The layer beneath it
 * repeats the text with the same font, padding, and wrapping rules; the
 * textarea's own glyphs are transparent, so its caret and selection paint over
 * the highlighted text it is editing. Both layers scroll with the surrounding
 * element rather than inside the textarea, which is why the surface renders the
 * whole source instead of a paged window.
 *
 * Highlighting is incremental and paced: {@link SourceHighlightSession}
 * re-tokenizes from the edited line in short slices, so one keystroke costs the
 * edited line rather than the file, and a large file colors in while the reader
 * types instead of blocking the first frame. Sources above the size caps below
 * render as a plain, uncolored textarea: a file that large cannot afford a DOM
 * line per row.
 */
import { memo, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode, Ref } from 'react'
import { CodeToolbar } from './CodeToolbar.tsx'
import type { CodeToolbarLabels } from './CodeToolbar.tsx'
import {
  SourceHighlightSession, grammarLoadCount, subscribeGrammarLoaded,
} from './markdown/highlight.ts'
import type { HighlightSpan } from './markdown/highlight.ts'
import css from './SourceEditor.module.css'

/** Largest source rendered as highlighted lines, in UTF-16 units. */
const HIGHLIGHT_MAX_CHARS = 800_000

/** Largest source rendered as highlighted lines; bigger files keep the plain textarea. */
const HIGHLIGHT_MAX_LINES = 5_000

/** Tokenization time one slice may spend; the task boundary after it belongs to layout and paint. */
const SLICE_MS = 6

/**
 * Props of {@link SourceEditor}. Every product-visible string arrives localized
 * from the owning pane.
 */
export interface SourceEditorProps {
  /** Complete source text; CRLF and CR line endings are normalized for display only. */
  readonly value: string
  /** Grammar hint selected from the file name; an unknown language renders uncolored. */
  readonly language: string | undefined
  /** Whether long lines wrap instead of scrolling horizontally. */
  readonly wrap: boolean
  /** Whether the surface refuses edits, as while a read or a save is pending. */
  readonly readOnly: boolean
  /** Accessible name of the editing element. */
  readonly label: string
  /** Id of the failure message this surface describes itself with. */
  readonly describedBy?: string | undefined
  /** Banner language fallback and line-wrapping action names. */
  readonly labels: CodeToolbarLabels
  /** Save-state text at the banner's end; each change is announced politely. */
  readonly status: string
  /** Toggle line wrapping; omitted when the owner does not offer the choice. */
  readonly onWrap?: (() => void) | undefined
  /** Report one replacement of the whole source. @param value - the textarea's text, with LF line endings. */
  readonly onChange: (value: string) => void
  /** The editing element, for the owner's focus control. */
  readonly inputRef?: Ref<HTMLTextAreaElement> | undefined
  /** The scrollport that moves both layers, for an owner that must restore the reading position. */
  readonly scrollerRef?: Ref<HTMLDivElement> | undefined
}

/**
 * Split one source text into the lines the textarea displays. The textarea
 * normalizes CRLF and CR to LF, so the painted layer must too.
 * @param value - the source text.
 * @returns one entry per displayed line, including the empty line a trailing newline opens.
 */
function sourceLines(value: string): string[] {
  return value.replace(/\r\n|\r/g, '\n').split('\n')
}

/** One painted source line; memoized so a keystroke repaints only the lines whose runs changed. */
const SourceLine = memo(function SourceLine({ index, text, runs }: {
  readonly index: number
  readonly text: string
  readonly runs: readonly HighlightSpan[] | undefined
}): ReactNode {
  return (
    <div className={css.line} data-source-editor-line={index + 1}>
      <span className={css.lineNumber} aria-hidden="true">{index + 1}</span>
      {runs === undefined || runs.length === 0
        ? text
        : runs.map((run, runIndex) => <span key={runIndex} style={run.style}>{run.text}</span>)}
    </div>
  )
})

/**
 * Render one file's source as an editable, syntax-highlighted surface.
 * @param props - the source text, its language and wrapping, and the owner's edit callbacks.
 * @returns the banner and the editing surface.
 */
export function SourceEditor({
  value, language, wrap, readOnly, label, describedBy, labels, status, onWrap, onChange, inputRef, scrollerRef,
}: SourceEditorProps): ReactNode {
  // Splitting an over-cap source would allocate a line array for a surface that
  // renders no lines, so the size test comes first.
  const splittable = value.length <= HIGHLIGHT_MAX_CHARS
  const lines = useMemo(() => (splittable ? sourceLines(value) : ['']), [splittable, value])
  const highlighted = splittable && lines.length <= HIGHLIGHT_MAX_LINES
  // A lazily loaded grammar registers later; re-render so the surface picks it up.
  const grammarLoads = useSyncExternalStore(subscribeGrammarLoaded, grammarLoadCount, grammarLoadCount)
  const sessionRef = useRef<SourceHighlightSession | undefined>(undefined)
  sessionRef.current ??= new SourceHighlightSession()
  const highlight = sessionRef.current
  // Adopting the current text belongs to this render: the painted lines must
  // match the textarea in the frame that paints them. Tokenizing the remaining
  // lines happens below, after paint.
  if (highlighted) highlight.reconcile(lines, language)
  const [, advanced] = useReducer((pass: number) => pass + 1, 0)
  useEffect(() => {
    if (!highlighted || !highlight.highlightable || highlight.complete) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // A task boundary between slices lets the browser paint the lines finished so far,
    // without depending on a frame clock that a hidden tab or a test environment may lack.
    const step = (): void => {
      if (cancelled) return
      if (highlight.advance(performance.now() + SLICE_MS)) advanced()
      if (!highlight.complete) timer = setTimeout(step, 0)
    }
    step()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [highlight, highlighted, lines, language, grammarLoads])
  const gutter = { '--source-editor-gutter': `${String(lines.length).length}ch` } as CSSProperties
  return (
    <div
      className={css.root}
      data-source-editor={highlighted ? 'highlighted' : 'plain'}
      data-wrap={wrap ? 'wrap' : 'nowrap'}
      style={gutter}
    >
      <CodeToolbar lang={language} status={status} statusLive labels={labels}
        wrapped={wrap} onWrap={onWrap} />
      <div ref={scrollerRef} className={css.scroller}>
        <div className={css.layer}>
          {highlighted && (
            <pre className={css.code} aria-hidden="true">
              {lines.map((text, index) => <SourceLine key={index} index={index} text={text} runs={highlight.runs(index)} />)}
            </pre>
          )}
          <textarea
            ref={inputRef}
            className={css.input}
            value={value}
            aria-label={label}
            aria-describedby={describedBy}
            readOnly={readOnly}
            wrap={wrap ? 'soft' : 'off'}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            onChange={(event) => { onChange(event.currentTarget.value) }}
          />
        </div>
      </div>
    </div>
  )
}
