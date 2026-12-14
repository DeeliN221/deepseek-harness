/** The changed-files tree: directory grouping, joined prefixes, and the rows a folded card keeps. */
import { describe, expect, it } from 'vitest'
import type { WorkspaceChangedFile } from '@deepseek-ai/dsh-workspace-changes/types'
import { buildChangedFilesTree, changedFilesRows, type ChangedFilesNode } from '../src/changed-files-tree.ts'

function file(display: string, added = 1, deleted = 0): WorkspaceChangedFile {
  return { path: display, display, added, deleted }
}

/** Directory names at each level, with a trailing slash, and file names as they render. */
function outline(nodes: readonly ChangedFilesNode[]): unknown {
  return nodes.map(node => node.file === undefined
    ? { [`${node.name}/`]: node.count, children: outline(node.children) }
    : node.name)
}

describe('buildChangedFilesTree', () => {
  it('groups files under their directories and counts them', () => {
    const tree = buildChangedFilesTree([file('config/a.json'), file('config/design/token.txt'), file('src/index.ts'), file('README.md')])
    expect(outline(tree)).toEqual([
      { 'config/': 2, children: [{ 'design/': 1, children: ['token.txt'] }, 'a.json'] },
      { 'src/': 1, children: ['index.ts'] },
      'README.md',
    ])
  })

  it('joins a directory whose only child is a directory', () => {
    const tree = buildChangedFilesTree([file('packages/api/terminal/src/index.ts')])
    expect(outline(tree)).toEqual([{ 'packages/api/terminal/src/': 1, children: ['index.ts'] }])
  })

  it('keeps a joined directory apart when a file shares its level', () => {
    const tree = buildChangedFilesTree([file('a/b/c.ts'), file('a/b/d.ts'), file('a/readme.md')])
    expect(outline(tree)).toEqual([{ 'a/': 3, children: [{ 'b/': 2, children: ['c.ts', 'd.ts'] }, 'readme.md'] }])
  })

  it('keeps the summary index of every file so reviews open on the right one', () => {
    const tree = buildChangedFilesTree([file('b.ts'), file('a/x.ts')])
    const leaves = (nodes: readonly ChangedFilesNode[]): number[] =>
      nodes.flatMap(node => node.file === undefined ? leaves(node.children) : [node.file.index])
    expect(leaves(tree)).toEqual([1, 0])
    expect(tree.find(node => node.file !== undefined)?.file?.file.display).toBe('b.ts')
  })

  it('treats the relative, home, and absolute display forms as ordinary directories', () => {
    const tree = buildChangedFilesTree([file('../../var/state/a.md'), file('~/notes/b.md'), file('/etc/c.conf')])
    expect(outline(tree)).toEqual([
      { '/etc/': 1, children: ['c.conf'] },
      { '../../var/state/': 1, children: ['a.md'] },
      { '~/notes/': 1, children: ['b.md'] },
    ])
  })

  it('renders no row for an empty summary', () => {
    expect(buildChangedFilesTree([])).toEqual([])
  })
})

describe('changedFilesRows', () => {
  const tree = buildChangedFilesTree([
    file('config/a.json'), file('config/b.json'), file('config/c.json'), file('src/index.ts'), file('src/util.ts'),
  ])

  it('emits directory rows without spending the file budget', () => {
    const layout = changedFilesRows(tree, { budget: 2, closed: new Set() })
    expect(layout.rows.map(row => row.node.name)).toEqual(['config', 'a.json', 'b.json'])
    expect(layout.folded).toBe(true)
  })

  it('stops after the budget and reports the files it kept out', () => {
    const layout = changedFilesRows(tree, { budget: 3, closed: new Set() })
    expect(layout.rows.map(row => `${row.depth}:${row.node.name}`)).toEqual([
      '0:config', '1:a.json', '1:b.json', '1:c.json',
    ])
    expect(layout.folded).toBe(true)
  })

  it('reports nothing folded when every file fits', () => {
    const layout = changedFilesRows(tree, { budget: 5, closed: new Set() })
    expect(layout.rows).toHaveLength(7)
    expect(layout.folded).toBe(false)
  })

  it('hides the files below a folded directory and marks the row', () => {
    const layout = changedFilesRows(tree, { budget: 10, closed: new Set(['config']) })
    expect(layout.rows.map(row => `${row.depth}:${row.node.name}:${row.folded === true ? 'folded' : 'open'}`)).toEqual([
      '0:config:folded', '0:src:open', '1:index.ts:open', '1:util.ts:open',
    ])
    expect(layout.folded).toBe(true)
  })

  it('emits nothing when the budget is spent before the first row', () => {
    expect(changedFilesRows(tree, { budget: 0, closed: new Set() })).toEqual({ rows: [], folded: true })
  })
})
