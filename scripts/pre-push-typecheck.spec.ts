/** Pre-push ref parsing and remote containment decisions. */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parsePrePushLines, remoteContainsAll } from './pre-push-typecheck.ts'
import type { PrePushRef } from './pre-push-typecheck.ts'

const ZERO = '0'.repeat(40)

function git(root: string, args: readonly string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (result.error !== undefined || result.status !== 0) throw new Error(result.stderr || String(result.error))
  return result.stdout.trim()
}

function repositoryWithRemote(): { readonly root: string } {
  const base = mkdtempSync(join(tmpdir(), 'dsh-prepush-'))
  onTestFinished(() => { rmSync(base, { recursive: true, force: true }) })
  const remote = join(base, 'remote.git')
  const root = join(base, 'work')
  git(base, ['init', '--bare', '-q', remote])
  git(base, ['init', '-q', root])
  git(root, ['config', 'user.email', 'test@example.com'])
  git(root, ['config', 'user.name', 'Test'])
  git(root, ['remote', 'add', 'origin', remote])
  git(root, ['commit', '-q', '--allow-empty', '-m', 'initial'])
  git(root, ['config', 'branch.master.remote', 'origin'])
  return { root }
}

describe('parsePrePushLines', () => {
  it('keeps valid ref updates and ignores malformed lines', () => {
    expect(parsePrePushLines([
      `refs/heads/master ${'1'.repeat(40)} refs/heads/master ${ZERO}`,
      'not a ref line',
      `refs/heads/topic ${'2'.repeat(40)} refs/heads/topic ${'3'.repeat(40)}`,
      '',
    ].join('\n'))).toEqual([
      { localRef: 'refs/heads/master', localOid: '1'.repeat(40), remoteRef: 'refs/heads/master', remoteOid: ZERO },
      { localRef: 'refs/heads/topic', localOid: '2'.repeat(40), remoteRef: 'refs/heads/topic', remoteOid: '3'.repeat(40) },
    ])
  })
})

describe('remoteContainsAll', () => {
  it('treats deleted refs as requiring no type check', () => {
    expect(remoteContainsAll(process.cwd(), [{
      localRef: 'refs/heads/old', localOid: ZERO, remoteRef: 'refs/heads/old', remoteOid: '4'.repeat(40),
    }])).toBe(true)
  })

  it('detects commits already contained by the remote branch', () => {
    const { root } = repositoryWithRemote()
    const first = git(root, ['rev-parse', 'HEAD'])
    const ref = (localOid: string): PrePushRef => ({
      localRef: 'refs/heads/master', localOid, remoteRef: 'refs/heads/master', remoteOid: ZERO,
    })
    expect(remoteContainsAll(root, [ref(first)])).toBe(false)
    git(root, ['push', '-q', 'origin', 'HEAD:refs/heads/master'])
    expect(remoteContainsAll(root, [ref(first)])).toBe(true)
    git(root, ['commit', '-q', '--allow-empty', '-m', 'second'])
    const second = git(root, ['rev-parse', 'HEAD'])
    expect(remoteContainsAll(root, [ref(second)])).toBe(false)
    git(root, ['push', '-q', 'origin', 'HEAD:refs/heads/master'])
    expect(remoteContainsAll(root, [ref(second)])).toBe(true)
  })
})
