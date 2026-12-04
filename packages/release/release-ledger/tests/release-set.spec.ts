import { describe, expect, it } from 'vitest'
import { profileDigest } from '../src/digest.ts'
import {
  admittedPlugins,
  describeDivergence,
  filteredPlugins,
  releaseSetId,
  rosterOf,
} from '../src/release-set.ts'
import type { PluginPin, ReleaseSet } from '../src/types.ts'

/** Three pins in roster order, exercising names the allowlist can drop. */
const PINS: readonly PluginPin[] = [
  { name: '@deepseek-ai/dsh-base', version: '0.2.18', sha256: 'a'.repeat(64) },
  { name: 'dsh-bot-team', version: '1.3.2', sha256: 'b'.repeat(64) },
  { name: 'craft-reasoning', version: '2026.11.18', sha256: 'c'.repeat(64) },
]

/** A set whose identity components are long enough to be truncated. */
const SET: ReleaseSet = {
  id: releaseSetId('0.2.18', '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037', '19f606a87c49daa02dc40d6f109b81f45698ec8d469b2ce6552eea7b6785058c'),
  version: '0.2.18',
  sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
  manifestSha256: 'd'.repeat(64),
  profileSha256: '19f606a87c49daa02dc40d6f109b81f45698ec8d469b2ce6552eea7b6785058c',
  plugins: PINS,
}

describe('releaseSetId', () => {
  it('keeps the version readable and truncates both digests', () => {
    expect(SET.id).toBe('0.2.18-28c0ecb3-19f606a8')
  })

  it('rejects an empty version and a commit too short to identify', () => {
    expect(() => releaseSetId('', 'abcdef12', 'f'.repeat(64))).toThrow(/product version/)
    expect(() => releaseSetId('0.2.18', 'abc', 'f'.repeat(64))).toThrow(/shorter than 8/)
    expect(() => releaseSetId('0.2.18', 'abcdef12', 'abc')).toThrow(/shorter than 8/)
  })
})

describe('rosterOf', () => {
  it('indexes every pinned package', () => {
    expect([...rosterOf(SET).keys()]).toEqual(['@deepseek-ai/dsh-base', 'dsh-bot-team', 'craft-reasoning'])
  })

  it('refuses a roster that pins one package twice', () => {
    const doubled = { ...SET, plugins: [...PINS, PINS[1] as PluginPin] }
    expect(() => rosterOf(doubled)).toThrow(/pins dsh-bot-team twice/)
  })
})

describe('admittedPlugins', () => {
  it('returns the admitted pins in roster order, not allowlist order', () => {
    const admitted = admittedPlugins(SET, { plugins: ['craft-reasoning', '@deepseek-ai/dsh-base'] })
    expect(admitted.map(pin => pin.name)).toEqual(['@deepseek-ai/dsh-base', 'craft-reasoning'])
  })

  it('rejects an allowlist that admits a package the set does not carry', () => {
    expect(() => admittedPlugins(SET, { plugins: ['@deepseek-ai/dsh-base', 'dsh-better-sidebar'] }))
      .toThrow(/outside release set .*: dsh-better-sidebar/)
  })

  it('rejects a repeated name', () => {
    expect(() => admittedPlugins(SET, { plugins: ['dsh-bot-team', 'dsh-bot-team'] })).toThrow(/twice/)
  })

  it('accepts an empty allowlist as loading nothing', () => {
    expect(admittedPlugins(SET, { plugins: [] })).toEqual([])
  })
})

describe('filteredPlugins', () => {
  it('reports what the device drops, sorted, so the panel can name it', () => {
    expect(filteredPlugins(SET, { plugins: ['@deepseek-ai/dsh-base'] }))
      .toEqual(['craft-reasoning', 'dsh-bot-team'])
  })

  it('reports nothing when the allowlist admits the whole roster', () => {
    expect(filteredPlugins(SET, { plugins: PINS.map(pin => pin.name) })).toEqual([])
  })
})

describe('describeDivergence', () => {
  it('reports no difference when both devices run the same set and roster', () => {
    const allowlist = { plugins: PINS.map(pin => pin.name) }
    expect(describeDivergence({ set: SET, allowlist }, { set: SET, allowlist })).toBeNull()
  })

  it('distinguishes a different set from a different allowlist', () => {
    const full = { plugins: PINS.map(pin => pin.name) }
    const other = { ...SET, id: '0.2.17-4a57dd4b-19f606a8' }
    expect(describeDivergence({ set: SET, allowlist: full }, { set: other, allowlist: full }))
      .toMatch(/release set differs/)
    expect(describeDivergence({ set: SET, allowlist: full }, { set: SET, allowlist: { plugins: ['@deepseek-ai/dsh-base'] } }))
      .toMatch(/only one side loads craft-reasoning, dsh-bot-team/)
  })

  it('treats two devices that drop different packages as divergent', () => {
    const left = { set: SET, allowlist: { plugins: ['@deepseek-ai/dsh-base', 'dsh-bot-team'] } }
    const right = { set: SET, allowlist: { plugins: ['@deepseek-ai/dsh-base', 'craft-reasoning'] } }
    expect(describeDivergence(left, right)).toBe('allowlists differ: only one side loads craft-reasoning, dsh-bot-team')
  })
})

describe('profileDigest', () => {
  it('is independent of the order the snapshot was read in', () => {
    const a = profileDigest({ 'package.json': '{"a":1}', 'cordis.patch.yml': '[]' })
    const b = profileDigest({ 'cordis.patch.yml': '[]', 'package.json': '{"a":1}' })
    expect(a).toBe(b)
  })

  it('changes when a file changes, a file is added, or a path is renamed', () => {
    const base = profileDigest({ 'package.json': '{"a":1}' })
    expect(profileDigest({ 'package.json': '{"a":2}' })).not.toBe(base)
    expect(profileDigest({ 'package.json': '{"a":1}', 'pnpm-lock.yaml': 'x' })).not.toBe(base)
    expect(profileDigest({ 'package.JSON': '{"a":1}' })).not.toBe(base)
  })

  it('keeps a path and its content from hashing to the same digest as the pair swapped', () => {
    expect(profileDigest({ a: 'b' })).not.toBe(profileDigest({ b: 'a' }))
  })
})
