import { describe, expect, it } from 'vitest'
import { describeVerdict, evaluateGate } from '../src/health.ts'
import { releaseSetId } from '../src/release-set.ts'
import type { HealthGateObservation, ReleaseSet } from '../src/types.ts'

/** Set root the process must run from. */
const SET_ROOT = '/home/x/.local/share/dsh/release-sets/2026.12.01-1'

/** A set the gate judges against. */
const SET: ReleaseSet = {
  id: releaseSetId('0.2.18', '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037', 'a'.repeat(64)),
  version: '0.2.18',
  sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
  manifestSha256: 'd'.repeat(64),
  profileSha256: 'a'.repeat(64),
  plugins: [{ name: '@deepseek-ai/dsh-base', version: '0.2.18', sha256: 'b'.repeat(64) }],
}

/** An observation that satisfies every criterion. */
const GOOD: HealthGateObservation = {
  version: '0.2.18',
  localPort401: true,
  processPath: `${SET_ROOT}/dsh-launch`,
  requiredPluginsActive: true,
  imageUploadOk: true,
  clientBundlesOk: true,
}

describe('evaluateGate', () => {
  it('passes only when every criterion holds', () => {
    const verdict = evaluateGate(SET, GOOD, SET_ROOT)
    expect(verdict.pass).toBe(true)
    expect(verdict.failures).toEqual([])
    expect(verdict.checks).toHaveLength(6)
  })

  it('accepts a set root written with a trailing slash', () => {
    expect(evaluateGate(SET, GOOD, `${SET_ROOT}/`).pass).toBe(true)
  })

  it('fails a host that starts at the right version but cannot upload an image', () => {
    const verdict = evaluateGate(SET, { ...GOOD, imageUploadOk: false }, SET_ROOT)
    expect(verdict.pass).toBe(false)
    expect(verdict.failures.map(check => check.id)).toEqual(['imageUploadOk'])
    expect(describeVerdict(verdict)).toMatch(/health gate failed: imageUploadOk \(a real PNG upload did not round-trip\)/)
  })

  it('fails a process that runs from a different set than the one requested', () => {
    const verdict = evaluateGate(SET, { ...GOOD, processPath: '/home/x/.local/share/dsh/0.2.15-main-40a397ee/dsh-launch' }, SET_ROOT)
    expect(verdict.failures.map(check => check.id)).toEqual(['processPath'])
  })

  it('does not mistake a sibling directory sharing the root prefix for the set', () => {
    const verdict = evaluateGate(SET, { ...GOOD, processPath: `${SET_ROOT}-staging/dsh-launch` }, SET_ROOT)
    expect(verdict.failures.map(check => check.id)).toEqual(['processPath'])
  })

  it('names every failed criterion at once instead of stopping at the first', () => {
    const verdict = evaluateGate(SET, {
      version: '0.2.17',
      localPort401: true,
      processPath: `${SET_ROOT}/dsh-launch`,
      requiredPluginsActive: false,
      imageUploadOk: false,
      clientBundlesOk: true,
    }, SET_ROOT)
    expect(verdict.failures.map(check => check.id)).toEqual(['version', 'requiredPluginsActive', 'imageUploadOk'])
    expect(describeVerdict(verdict)).toContain('version (expected 0.2.18, saw 0.2.17)')
  })

  it('keeps the criteria order stable so two devices report alike', () => {
    const verdict = evaluateGate(SET, { ...GOOD, version: 'x', localPort401: false }, SET_ROOT)
    expect(verdict.checks.map(check => check.id)).toEqual([
      'version',
      'localPort401',
      'processPath',
      'requiredPluginsActive',
      'imageUploadOk',
      'clientBundlesOk',
    ])
  })
})

describe('describeVerdict', () => {
  it('renders a pass in one sentence', () => {
    expect(describeVerdict(evaluateGate(SET, GOOD, SET_ROOT))).toBe('health gate passed')
  })
})
