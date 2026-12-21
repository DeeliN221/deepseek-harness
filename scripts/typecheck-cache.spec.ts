/** Working-tree fingerprinting and shared type-check pass markers. */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { hasTypecheckPass, recordTypecheckPass, typecheckCacheDirectory, typecheckFingerprint } from './typecheck-cache.ts'

function git(root: string, args: readonly string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) throw new Error(result.stderr || String(result.error))
  return result.stdout
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-typecheck-cache-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  writeFileSync(join(root, 'tracked.ts'), 'export const value = 1\n')
  git(root, ['add', 'tracked.ts'])
  git(root, ['commit', '-qm', 'initial'])
  return root
}

describe('typecheck cache', () => {
  it('keys on tracked changes, untracked files, and compiler selection', () => {
    const root = repository()
    const first = typecheckFingerprint(root)
    expect(first).toMatch(/^[0-9a-f]{64}$/u)
    expect(typecheckFingerprint(root, { DSH_TYPESCRIPT_COMPILER: 'typescript6' })).toBe(typecheckFingerprint(root, {}))
    expect(typecheckFingerprint(root, { DSH_TYPESCRIPT_COMPILER: 'typescript6' })).not.toBe(typecheckFingerprint(root, { DSH_TYPESCRIPT_COMPILER: 'tsrs' }))
    expect(typecheckFingerprint(root, { DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER: '1', CI: 'true' })).not.toBe(typecheckFingerprint(root, { DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER: '1', CI: 'false' }))
    writeFileSync(join(root, 'tracked.ts'), 'export const value = 2\n')
    const modified = typecheckFingerprint(root)
    expect(modified).not.toBe(first)
    writeFileSync(join(root, 'untracked.ts'), 'export const extra = true\n')
    expect(typecheckFingerprint(root)).not.toBe(modified)
  })

  it('records reusable passes under the common Git directory', () => {
    const root = repository()
    const fingerprint = typecheckFingerprint(root)
    if (fingerprint === undefined) throw new Error('expected a fingerprint')
    expect(typecheckCacheDirectory(root)).toBe(join(root, '.git', 'dsh-typecheck-cache'))
    expect(hasTypecheckPass(root, fingerprint)).toBe(false)
    recordTypecheckPass(root, fingerprint)
    expect(hasTypecheckPass(root, fingerprint)).toBe(true)
  })

  it('returns undefined outside a Git repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-typecheck-nogit-'))
    onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
    expect(typecheckFingerprint(root)).toBeUndefined()
    expect(typecheckCacheDirectory(root)).toBeUndefined()
  })
})
