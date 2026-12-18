import { describe, expect, it } from 'vitest'
import { executionDeadline, isSearchOnlyCommand } from '../src/execution-policy.ts'

describe('isSearchOnlyCommand', () => {
  it.each([
    ['plain grep', 'grep needle .'],
    ['plain find', 'find . -name "*.ts"'],
    ['absolute search executable', '/usr/bin/grep needle .'],
    ['environment assignment', 'FOO=1 BAR=2 grep needle .'],
    ['env assignment prefix', 'env FOO=1 grep needle .'],
    ['command prefix', 'command grep needle .'],
    ['env assignment followed by command prefix', 'env FOO=1 command grep needle .'],
    ['redirection target', 'grep needle . < input.txt > output.txt'],
    ['adjacent file descriptor redirection', 'grep needle . 2>/dev/null'],
    ['combined descriptor redirection', 'grep needle . >/dev/null 2>&1'],
    ['append redirection', 'grep needle . >> results.log'],
    ['glob argument', 'grep needle *.ts'],
    ['comment after command', 'grep needle . # narrow search'],
    ['search piped to head', 'grep needle . | head -n 20'],
    ['search piped with |&', 'grep needle . |& head -n 20'],
    ['find piped through filters', 'find . -type f | sort | uniq | wc -l'],
    ['filter piped into search', 'cat README.md | grep needle'],
    ['search piped into filter', 'grep needle README.md | cat'],
    ['multi-stage search and filters', 'cat README.md | grep needle | head -n 5'],
    ['egrep', 'egrep needle .'],
    ['fgrep', 'fgrep needle .'],
    ['rg', 'rg -n needle src'],
    ['fd', 'fd needle src'],
    ['fdfind', 'fdfind needle src'],
    ['locate', 'locate needle'],
    ['find with ordinary action', 'find . -name "*.ts" -print0'],
    ['find with search action', 'find . -name "*.ts" -exec grep needle {} +'],
    ['find with search action in execdir', 'find . -name "*.ts" -execdir grep needle {} +'],
    ['find with filter action', 'find . -name "*.ts" -exec cat {} \\;'],
    ['search chained with search', 'grep needle . && grep other .'],
    ['search chained with filter', 'grep needle . && head -n 20'],
    ['search with fallback search', 'grep needle . || grep other .'],
    ['search with fallback filter', 'grep needle . || echo missing'],
    ['search followed by another search', 'grep needle .; grep other .'],
    ['search with trailing semicolon', 'grep needle .;'],
    ['filter preceded by search', 'cat README.md && grep needle README.md'],
    ['rg with ordinary pre option value', 'rg --pretty needle src'],
  ])('accepts %s', (_name, command) => {
    expect(isSearchOnlyCommand(command)).toBe(true)
  })

  it.each([
    ['filter alone', 'cat README.md'],
    ['filter pipeline without a search', 'cat README.md | head -n 5'],
    ['unknown first executable with search argument', 'ls | grep needle'],
    ['search piped to unknown executable', 'grep needle . | xargs wc -l'],
    ['search piped to sort then xargs', 'grep needle . | sort | xargs wc -l'],
    ['echo mentioning grep', 'echo grep needle'],
    ['cli prompt mentioning grep', 'python -c "grep needle ."'],
    ['sed program mentioning grep', "sed -n '/grep/p' file"],
    ['search followed by newline', 'grep needle .\nls'],
    ['search followed by carriage return', 'grep needle .\rls'],
    ['command substitution', 'grep $(printf needle) .'],
    ['backtick substitution', 'grep `printf needle` .'],
    ['dynamic executable variable', '$GREP needle .'],
    ['find -exec non-search action', 'find . -name "*.ts" -exec rm {} +'],
    ['find -execdir non-search action', 'find . -name "*.ts" -execdir rm {} +'],
    ['find -exec unknown action', 'find . -name "*.ts" -exec ls {} +'],
    ['find -ok non-search action', 'find . -name "*.ts" -ok rm {} \\;'],
    ['find -okdir non-search action', 'find . -name "*.ts" -okdir rm {} \\;'],
    ['fd command execution', 'fd -x grep needle'],
    ['fd command execution with long flag', 'fd --exec grep needle'],
    ['fd batch command execution', 'fd -X grep needle'],
    ['fdfind command execution', 'fdfind --exec-batch grep needle'],
    ['rg preprocessor command', 'rg --pre grep needle src'],
    ['rg preprocessor command with equals', 'rg --pre=grep needle src'],
    ['missing redirection target', 'grep needle . >'],
    ['glob redirection target', 'grep needle . > *.log'],
    ['non-string redirection target after pipe', 'grep needle . > | head'],
    ['and operator with non-search', 'grep needle . && ls'],
    ['semicolon operator with non-search', 'grep needle .; ls'],
    ['or operator with non-search', 'grep needle . || ls'],
    ['unsupported pipe token', 'grep needle . |'],
  ])('rejects %s', (_name, command) => {
    expect(isSearchOnlyCommand(command)).toBe(false)
  })

  it('rejects a command whose executable was expanded from a variable', () => {
    expect(isSearchOnlyCommand('$GREP needle .')).toBe(false)
  })
})

describe('executionDeadline', () => {
  it('uses the general limit for ordinary commands', () => {
    expect(executionDeadline(false, 600_000, 1_000)).toBe(1_000)
  })

  it('leaves ordinary commands without a deadline when no general limit is configured', () => {
    expect(executionDeadline(false, 600_000, undefined)).toBeUndefined()
  })

  it('uses the scan limit for searches when no general limit is configured', () => {
    expect(executionDeadline(true, 600_000, undefined)).toBe(600_000)
  })

  it('uses the scan limit when it is shorter than the general limit', () => {
    expect(executionDeadline(true, 500, 1_000)).toBe(500)
  })

  it('caps a search at the general limit when it is shorter than the scan limit', () => {
    expect(executionDeadline(true, 600_000, 1_000)).toBe(1_000)
  })
})
