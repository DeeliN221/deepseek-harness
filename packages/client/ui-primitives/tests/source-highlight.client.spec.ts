import { describe, expect, it } from 'vitest'
import { SourceHighlightSession } from '../src/client/markdown/highlight.ts'
import type { SourceLineRuns } from '../src/client/markdown/highlight.ts'

/** One session's runs per line, the comparable view of its tokenization. */
function runsOf(session: SourceHighlightSession): (SourceLineRuns | undefined)[] {
  return Array.from({ length: session.lines.length }, (_, index) => session.runs(index))
}

/** Tokenize a whole source in one fresh session, as the reference full pass. */
function fullPass(text: string, lang = 'typescript'): SourceHighlightSession {
  const session = new SourceHighlightSession()
  session.reconcile(text.split('\n'), lang)
  session.advance(Number.POSITIVE_INFINITY)
  return session
}

const SOURCE = [
  'const answer: number = 42',
  'function greet(name: string): string {',
  '  return `hello ${name}`',
  '}',
  'export default greet',
  '',
].join('\n')

describe('SourceHighlightSession', () => {
  it('tokenizes every line the surface displays', () => {
    const session = fullPass(SOURCE)
    expect(session.highlightable).toBe(true)
    expect(session.complete).toBe(true)
    expect(session.lines).toEqual(SOURCE.split('\n'))
    const runs = runsOf(session)
    expect(runs).toHaveLength(6)
    for (const line of runs) expect(line).toBeDefined()
    // The keyword token carries the theme's keyword color, so the runs are really tokenized.
    expect(runs[0]?.some(span => span.style.color === 'var(--shiki-token-keyword)')).toBe(true)
  })

  it('reports an empty line with no runs and a complete pass', () => {
    const session = fullPass('')
    expect(session.complete).toBe(true)
    expect(session.runs(0)).toEqual([])
  })

  it('matches a full pass after edits anywhere in the source', () => {
    const session = fullPass(SOURCE)
    const edits = [
      SOURCE.replace('42', '43'),
      SOURCE.replace('function greet', 'export function greet'),
      SOURCE.replace('  return `hello ${name}`\n', ''),
      `${SOURCE}added export const tail = 1`,
      SOURCE.replace('export default greet', '/* open comment\nexport default greet'),
    ]
    for (const text of edits) {
      session.reconcile(text.split('\n'), 'typescript')
      session.advance(Number.POSITIVE_INFINITY)
      expect(runsOf(session)).toEqual(runsOf(fullPass(text)))
    }
  })

  it('reuses the runs of lines whose grammar state resynchronizes', () => {
    const session = fullPass(SOURCE)
    const untouchedTail = session.runs(5)
    session.reconcile(SOURCE.replace('42', '43').split('\n'), 'typescript')
    session.advance(Number.POSITIVE_INFINITY)
    // The edited line keeps the grammar state it ended with, so the rest is adopted, not re-tokenized.
    expect(session.runs(5)).toBe(untouchedTail)
  })

  it('re-tokenizes later lines when the edited line leaves a different grammar state', () => {
    const openComment = '/* open comment\nexport default greet'
    const session = fullPass(openComment)
    const closedTail = session.runs(1)
    session.reconcile('// open comment\nexport default greet'.split('\n'), 'typescript')
    session.advance(Number.POSITIVE_INFINITY)
    expect(session.runs(1)).not.toBe(closedTail)
    expect(runsOf(session)).toEqual(runsOf(fullPass('// open comment\nexport default greet')))
  })

  it('renders plain lines while no grammar is available', () => {
    const session = new SourceHighlightSession()
    session.reconcile(['answer = 42'], 'not-a-language')
    expect(session.highlightable).toBe(false)
    expect(session.advance(Number.POSITIVE_INFINITY)).toBe(false)
    expect(session.complete).toBe(false)
    expect(session.runs(0)).toBeUndefined()
  })

  it('drops every recorded state when the language changes', () => {
    const session = fullPass(SOURCE)
    session.reconcile(SOURCE.split('\n'), 'json')
    expect(session.complete).toBe(false)
    expect(session.runs(0)).toBeUndefined()
    session.advance(Number.POSITIVE_INFINITY)
    expect(runsOf(session)).toEqual(runsOf(fullPass(SOURCE, 'json')))
  })

  it('yields after one line when the deadline has already passed', () => {
    const session = new SourceHighlightSession()
    session.reconcile(SOURCE.split('\n'), 'typescript')
    expect(session.advance(Number.NEGATIVE_INFINITY)).toBe(true)
    expect(session.complete).toBe(false)
    expect(session.runs(0)).toBeDefined()
    expect(session.runs(1)).toBeUndefined()
    session.advance(Number.POSITIVE_INFINITY)
    expect(session.complete).toBe(true)
  })
})
