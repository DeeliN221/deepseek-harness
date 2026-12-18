/** Execution limits for file discovery and text search commands. */
import { basename } from 'node:path'
import parse from 'shell-quote/parse.js'

const SEARCH = new Set(['find', 'grep', 'egrep', 'fgrep', 'rg', 'fd', 'fdfind', 'locate'])
const FILTER = new Set(['head', 'tail', 'sort', 'uniq', 'wc', 'cut', 'tr', 'cat', 'echo', 'printf', 'true', 'false'])
const SEPARATOR = new Set(['|', '|&', '&&', '||', ';'])
const REDIRECTION = new Set(['<', '>', '>>', '>&', '<&', '>|', '&>', '&>>'])
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const DYNAMIC = '\0'

/** Identify the executable without resolving variables or inspecting the filesystem. */
function executableOf(words: readonly string[]): { name: string; args: readonly string[] } | undefined {
  let index = 0
  while (/^[A-Za-z_]\w*=/.test(words[index] ?? '')) index++
  if (basename(words[index] ?? '') === 'env') {
    index++
    if (words[index] === '--') index++
    while (/^[A-Za-z_]\w*=/.test(words[index] ?? '')) index++
  }
  if (words[index] === 'command') {
    index++
    if (words[index] === '--') index++
  }
  const executable = words[index]
  if (!executable || executable.includes(DYNAMIC)) return undefined
  return { name: basename(executable), args: words.slice(index + 1) }
}

/**
 * Identify a search or a command list consisting entirely of search and output-filter commands. Unknown shell
 * syntax and other executables receive the regular command policy. The classifier is a command-duration policy,
 * not a shell security parser.
 * @param command - Input to Bash.
 * @returns Whether the search execution limit applies.
 */
export function isSearchOnlyCommand(command: string): boolean {
  // shell-quote splits literal words and operators, but does not interpret nested shell programs or newlines.
  if (/[\r\n`]|\$\(/.test(command)) return false
  let tokens: parse.ParseEntry[]
  try {
    tokens = parse(command, () => DYNAMIC)
  } catch (error) {
    void error // Invalid or unsupported shell syntax cannot establish a search-only command.
    return false
  }
  let search = false
  let words: string[] = []
  const finish = (): boolean => {
    const executable = executableOf(words)
    if (!executable) return false
    const isSearch = SEARCH.has(executable.name)
    if (!isSearch && !FILTER.has(executable.name)) return false
    if (executable.name === 'find') {
      for (const [index, arg] of executable.args.entries()) {
        if (!FIND_ACTIONS.has(arg)) continue
        const action = executableOf(executable.args.slice(index + 1))
        if (!action || (!SEARCH.has(action.name) && !FILTER.has(action.name))) return false
      }
    }
    if ((executable.name === 'fd' || executable.name === 'fdfind')
      && executable.args.some(arg => /^(-[xX]|--exec(?:-batch)?)(?:$|=)/.test(arg))) return false
    if (executable.name === 'rg' && executable.args.some(arg => /^--pre(?:$|=)/.test(arg))) return false
    search ||= isSearch
    words = []
    return true
  }
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === undefined) return false
    if (typeof token === 'string') {
      words.push(token)
      continue
    }
    if ('comment' in token) break
    if (token.op === 'glob') {
      words.push(DYNAMIC)
      continue
    }
    if (SEPARATOR.has(token.op)) {
      if (!finish()) return false
      if (token.op === ';' && index === tokens.length - 1) return search
      continue
    }
    if (REDIRECTION.has(token.op)) {
      const target = tokens[++index]
      if (typeof target !== 'string') return false
      continue
    }
    return false
  }
  return finish() && search
}

/**
 * Resolve the total deadline.
 * @param search - Whether the command consists only of searches and output filters.
 * @param scanTimeoutMs - Configured search deadline.
 * @param generalTimeoutMs - Optional limit for all commands.
 * @returns Total execution limit in milliseconds, or undefined for unlimited job duration.
 */
export function executionDeadline(search: boolean, scanTimeoutMs: number, generalTimeoutMs: number | undefined): number | undefined {
  if (!search) return generalTimeoutMs
  return Math.min(scanTimeoutMs, generalTimeoutMs ?? scanTimeoutMs)
}
