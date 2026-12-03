import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { profileDigest, sha256Hex } from '../src/digest.ts'
import { artifactTarballs, materializeSet, PROFILE_FILES } from '../src/materialize.ts'

/** Root the test builds artifacts and sets under. */
let root: string

/** Artifact directory holding a manifest and two tarballs. */
let artifactDir: string

/** Profile directory holding the files a set snapshots. */
let profileDir: string

/** Where sets are materialized. */
let setsDir: string

/** The tarball bytes, so the manifest can name their digests truthfully. */
const TARBALLS = {
  'deepseek-ai-dsh-0.2.18.tgz': 'dsh-bytes',
  'deepseek-ai-cordis-4.1.0.tgz': 'cordis-bytes',
} as const

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-materialize-'))
  artifactDir = join(root, 'artifact')
  profileDir = join(root, 'profile')
  setsDir = join(root, 'sets')
  await mkdir(artifactDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  for (const [name, bytes] of Object.entries(TARBALLS)) {
    await writeFile(join(artifactDir, name), bytes, 'utf8')
  }
  await writeFile(join(artifactDir, 'release-manifest.json'), JSON.stringify({
    version: '0.2.18',
    sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
    packages: [
      { name: '@deepseek-ai/dsh', version: '0.2.18', fileName: 'deepseek-ai-dsh-0.2.18.tgz', sha256: sha256Hex('dsh-bytes') },
      { name: '@deepseek-ai/cordis', version: '4.1.0', fileName: 'deepseek-ai-cordis-4.1.0.tgz', sha256: sha256Hex('cordis-bytes') },
    ],
  }), 'utf8')
  await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web"}', 'utf8')
  await writeFile(join(profileDir, 'cordis.patch.yml'), '[]', 'utf8')
})

/** Materialize the fixture into its own directory. */
function materializeInto(name = 'set-1'): Promise<ReturnType<typeof materializeSet> extends Promise<infer T> ? T : never> {
  return materializeSet({
    artifactDir,
    profileDir,
    destination: join(setsDir, name),
  }) as never
}

describe('materializeSet', () => {
  it('writes a set whose identity is derived from the artifact and the profile', async () => {
    const set = await materializeInto()
    expect(set.version).toBe('0.2.18')
    expect(set.id).toBe(`0.2.18-28c0ecb3-${profileDigest({
      'package.json': '{"name":"dsh-profile-web"}',
      'cordis.patch.yml': '[]',
    }).slice(0, 8)}`)
    expect(set.plugins.map(pin => pin.name)).toEqual(['@deepseek-ai/cordis', '@deepseek-ai/dsh'])
    expect(set.plugins[1]?.sha256).toBe(sha256Hex('dsh-bytes'))
  })

  it('copies the artifact bytes and the profile files beside the descriptor', async () => {
    const set = await materializeInto()
    const written = await readFile(join(setsDir, 'set-1', PROFILE_FILES[0]), 'utf8')
    expect(written).toBe('{"name":"dsh-profile-web"}')
    expect(await readFile(join(setsDir, 'set-1', 'deepseek-ai-dsh-0.2.18.tgz'), 'utf8')).toBe('dsh-bytes')
    expect(set.manifestSha256).toBe(sha256Hex(await readFile(join(artifactDir, 'release-manifest.json'))))
  })

  it('returns the existing set unchanged instead of rewriting identical bytes', async () => {
    const first = await materializeInto()
    const second = await materializeInto()
    expect(second).toEqual(first)
  })

  it('changes the identity when the profile changes, so two devices cannot confuse them', async () => {
    const first = await materializeInto('a')
    await writeFile(join(profileDir, 'package.json'), '{"name":"dsh-profile-web","extra":true}', 'utf8')
    const second = await materializeInto('b')
    expect(second.id).not.toBe(first.id)
  })

  it('refuses an artifact whose manifest lists no packages', async () => {
    await writeFile(join(artifactDir, 'release-manifest.json'), JSON.stringify({ version: '0.2.18', sourceCommit: 'abc', packages: [] }), 'utf8')
    await expect(materializeInto()).rejects.toThrow(/lists no packages/)
  })

  it('refuses a package the manifest names without a digest', async () => {
    await writeFile(join(artifactDir, 'release-manifest.json'), JSON.stringify({
      version: '0.2.18',
      sourceCommit: 'abc',
      packages: [{ name: '@deepseek-ai/dsh', version: '0.2.18', fileName: 'x.tgz', sha256: '' }],
    }), 'utf8')
    await expect(materializeInto()).rejects.toThrow(/without a sha256/)
  })

  it('refuses a profile directory that holds none of the expected files', async () => {
    await mkdir(join(root, 'empty-profile'), { recursive: true })
    await expect(materializeSet({ artifactDir, profileDir: join(root, 'empty-profile'), destination: join(setsDir, 'x') }))
      .rejects.toThrow(/holds none of the expected files/)
  })

  it('tolerates a profile that omits the optional files', async () => {
    const set = await materializeInto()
    expect(set.profileSha256).toBe(profileDigest({
      'package.json': '{"name":"dsh-profile-web"}',
      'cordis.patch.yml': '[]',
    }))
  })
})

describe('artifactTarballs', () => {
  it('lists the tarballs an artifact carries and ignores everything else', async () => {
    expect(await artifactTarballs(artifactDir)).toEqual(['deepseek-ai-cordis-4.1.0.tgz', 'deepseek-ai-dsh-0.2.18.tgz'])
  })
})
