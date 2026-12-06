import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../src/digest.ts'
import { ARTIFACT_MANIFEST, SET_DESCRIPTOR, discoverSets, loadSet } from '../src/inventory.ts'
import { releaseSetId } from '../src/release-set.ts'
import type { ReleaseSet } from '../src/types.ts'

/** Root the test materializes fake sets under. */
let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-inventory-'))
})

/**
 * Materialize a set directory the way an install would.
 * @param name - directory name under the root.
 * @param artifact - exact bytes of `release-manifest.json`.
 * @param overrides - descriptor fields to replace.
 * @returns the directory and the set it should load as.
 */
async function materialize(
  name: string,
  artifact: string,
  overrides: Partial<ReleaseSet> = {},
): Promise<{ directory: string; set: ReleaseSet }> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, ARTIFACT_MANIFEST), artifact, 'utf8')
  const profileSha256 = overrides.profileSha256 ?? 'a'.repeat(64)
  const set: ReleaseSet = {
    id: releaseSetId('0.2.18', '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037', profileSha256),
    version: '0.2.18',
    sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
    manifestSha256: sha256Hex(artifact),
    profileSha256,
    plugins: [
      { name: '@deepseek-ai/dsh-base', version: '0.2.18', sha256: 'b'.repeat(64) },
      { name: 'dsh-bot-team', version: '1.3.2', sha256: 'c'.repeat(64) },
    ],
    ...overrides,
  }
  await writeFile(join(directory, SET_DESCRIPTOR), JSON.stringify(set), 'utf8')
  return { directory, set }
}

describe('loadSet', () => {
  it('loads a materialized set and sorts its roster by name', async () => {
    const { directory, set } = await materialize('ok', '{"version":"0.2.18"}')
    const loaded = await loadSet(directory)
    expect(loaded).toEqual(set)
    expect(loaded.plugins.map(pin => pin.name)).toEqual(['@deepseek-ai/dsh-base', 'dsh-bot-team'])
  })

  it('rejects an artifact whose digest contradicts the descriptor', async () => {
    const { directory } = await materialize('edited', '{"version":"0.2.18"}')
    await writeFile(join(directory, ARTIFACT_MANIFEST), '{"version":"0.2.19"}', 'utf8')
    await expect(loadSet(directory)).rejects.toThrow(/descriptor claims/)
  })

  it('rejects a descriptor that disagrees with its own identity', async () => {
    const { directory } = await materialize('mismatch', '{}', { id: '0.2.17-4a57dd4b-aaaaaaaa' })
    await expect(loadSet(directory)).rejects.toThrow(/does not match its own facts/)
  })

  it('rejects a missing descriptor, a missing artifact, and malformed JSON', async () => {
    await expect(loadSet(join(root, 'absent'))).rejects.toThrow(/no release-set\.json/)
    const bare = join(root, 'bare')
    await mkdir(bare, { recursive: true })
    await writeFile(join(bare, SET_DESCRIPTOR), JSON.stringify({
      version: '0.2.18',
      sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
      manifestSha256: 'd'.repeat(64),
      profileSha256: 'a'.repeat(64),
      plugins: [],
    }), 'utf8')
    await expect(loadSet(bare)).rejects.toThrow(/no release-manifest\.json/)
    const bad = join(root, 'bad')
    await mkdir(bad, { recursive: true })
    await writeFile(join(bad, SET_DESCRIPTOR), '{not json', 'utf8')
    await expect(loadSet(bad)).rejects.toThrow(/is not JSON/)
  })

  it('rejects a roster entry without a sha256', async () => {
    const { directory } = await materialize('nopin', '{}')
    const set = JSON.parse(await readFile(join(directory, SET_DESCRIPTOR), 'utf8')) as { plugins: unknown }
    set.plugins = [{ name: 'dsh-bot-team', version: '1.3.2', sha256: '' }]
    await writeFile(join(directory, SET_DESCRIPTOR), JSON.stringify(set), 'utf8')
    await expect(loadSet(directory)).rejects.toThrow(/without a sha256/)
  })
})

describe('discoverSets', () => {
  it('treats a missing root as an empty inventory', async () => {
    expect(await discoverSets(join(root, 'nope'))).toEqual({ sets: [], rejected: [] })
  })

  it('keeps the verified sets while reporting the broken ones', async () => {
    await materialize('good', '{"a":1}')
    await mkdir(join(root, 'broken'), { recursive: true })
    await writeFile(join(root, 'broken', SET_DESCRIPTOR), '{}', 'utf8')
    const inventory = await discoverSets(root)
    expect(inventory.sets).toHaveLength(1)
    expect(inventory.sets[0]?.version).toBe('0.2.18')
    expect(inventory.rejected).toHaveLength(1)
    expect(inventory.rejected[0]?.directory).toBe(join(root, 'broken'))
  })

  it('returns sets in directory order so two devices list them alike', async () => {
    await materialize('b', '{"a":1}', { profileSha256: 'b'.repeat(64) })
    await materialize('a', '{"a":1}', { profileSha256: 'c'.repeat(64) })
    const inventory = await discoverSets(root)
    expect(inventory.sets).toHaveLength(2)
    expect(inventory.sets[0]?.profileSha256).toBe('c'.repeat(64))
  })
})
