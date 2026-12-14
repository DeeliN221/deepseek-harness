/**
 * The directory tree a turn's changed display paths describe, and the rows a
 * folded card shows. Display paths come from the summary in slash-separated
 * form: relative to the working directory, `../` above it, `~` under the home
 * directory, otherwise absolute.
 */
import type { WorkspaceChangedFile } from '@deepseek-ai/dsh-workspace-changes/types'

/** A listed file with the summary index that addresses its comparison and review entry. */
export interface ChangedFileAt {
  readonly file: WorkspaceChangedFile
  /** Position of the file in the summary's `files`, which addresses its comparison and review entry. */
  readonly index: number
}

/** One node of the tree: a directory with the files below it, or a file leaf. */
export interface ChangedFilesNode {
  /** Directory name, with single-directory chains joined as `a/b`; the file name for a leaf. */
  readonly name: string
  /** Display path of the directory prefix or of the file, which identifies the node. */
  readonly path: string
  /** Children in directories-first order, then by name; empty for a leaf. */
  readonly children: readonly ChangedFilesNode[]
  /** Number of files at and below a directory; zero for a leaf. */
  readonly count: number
  /** Set on a file leaf. */
  readonly file?: ChangedFileAt
}

/** One rendered row: a directory at its depth, or a file leaf. */
export interface ChangedFilesRow {
  readonly node: ChangedFilesNode
  /** Nesting level, zero for a top-level entry. */
  readonly depth: number
  /** Set on a directory row the reader folded. */
  readonly folded?: boolean
}

/** The rows to render and whether anything stays out of them. */
export interface ChangedFilesLayout {
  readonly rows: readonly ChangedFilesRow[]
  /** Whether a folded directory or the row budget kept at least one file out of `rows`. */
  readonly folded: boolean
}

/** Mutable shape while the tree is assembled, before children are sorted and chains joined. */
interface DraftNode {
  name: string
  path: string
  children: DraftNode[]
  count: number
  file?: ChangedFileAt
}

/**
 * Build the tree the display paths describe. A directory is shown under every
 * ancestor it has, files sit where their last segment puts them, and a
 * directory holding exactly one directory is joined into one row (`src/api`)
 * so deep prefixes do not each cost a row.
 * @param files - the summary's files, in display order.
 * @returns top-level nodes in directories-first order; empty for no files.
 */
export function buildChangedFilesTree(files: readonly WorkspaceChangedFile[]): readonly ChangedFilesNode[] {
  const roots: DraftNode[] = []
  const directories = new Map<string, DraftNode>()
  files.forEach((file, index) => {
    const segments = file.display.split('/')
    let siblings = roots
    let prefix = ''
    for (const segment of segments.slice(0, -1)) {
      prefix = prefix === '' ? segment : `${prefix}/${segment}`
      let node = directories.get(prefix)
      if (node === undefined) {
        node = { name: segment, path: prefix, children: [], count: 0 }
        directories.set(prefix, node)
        siblings.push(node)
      }
      node.count += 1
      siblings = node.children
    }
    const name = file.display.slice(file.display.lastIndexOf('/') + 1)
    siblings.push({ name, path: file.display, children: [], count: 0, file: { file, index } })
  })
  return finish(roots)
}

/** Sort one level, then order and join its subtrees. */
function finish(nodes: readonly DraftNode[]): readonly ChangedFilesNode[] {
  return [...nodes].sort(byDirectoryThenName).map(node => node.file === undefined
    ? joinSingleDirectory({ name: node.name, path: node.path, children: finish(node.children), count: node.count })
    : { name: node.name, path: node.path, children: [], count: 0, file: node.file })
}

/** Directories lead their level; peers keep name order. */
function byDirectoryThenName(a: DraftNode, b: DraftNode): number {
  if ((a.file === undefined) !== (b.file === undefined)) return a.file === undefined ? -1 : 1
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/** Join a directory whose only child is a directory, repeated while that holds. */
function joinSingleDirectory(node: ChangedFilesNode): ChangedFilesNode {
  let joined = node
  while (joined.children.length === 1) {
    const only = joined.children[0]
    if (only === undefined || only.file !== undefined) break
    joined = { name: `${joined.name}/${only.name}`, path: only.path, children: only.children, count: only.count }
  }
  return joined
}

/**
 * Lay the tree out as rows: a directory is a row of its own, its files and
 * subdirectories follow it indented one level, and a directory the reader
 * folded hides its children. `budget` limits file rows only, so the directories
 * above them stay readable; rows stop after the budget, which is what
 * `folded` reports.
 * @param nodes - top-level nodes.
 * @param options - file rows to emit, and the directories the reader folded.
 * @returns the rows in display order, and whether anything stays out of them.
 */
export function changedFilesRows(
  nodes: readonly ChangedFilesNode[],
  options: { readonly budget: number; readonly closed: ReadonlySet<string> },
): ChangedFilesLayout {
  const rows: ChangedFilesRow[] = []
  let left = options.budget
  let folded = false
  const walk = (list: readonly ChangedFilesNode[], depth: number): void => {
    for (const node of list) {
      if (left <= 0) {
        folded = true
        return
      }
      if (node.file !== undefined) {
        rows.push({ node, depth })
        left -= 1
        continue
      }
      const isClosed = options.closed.has(node.path)
      rows.push({ node, depth, ...isClosed ? { folded: true } : {} })
      if (isClosed) {
        folded = true
        continue
      }
      walk(node.children, depth + 1)
    }
  }
  walk(nodes, 0)
  return { rows, folded }
}
