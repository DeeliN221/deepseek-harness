/** Turning an artifact and a profile into a switchable set on disk. @module @deepseek-ai/dsh-release-switcher/materialize */

import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { profileDigest, sha256Hex } from './digest.ts'
import { ARTIFACT_MANIFEST, SET_DESCRIPTOR, loadSet } from './inventory.ts'
import { releaseSetId } from './release-set.ts'
import type { PluginPin, ReleaseSet } from './types.ts'

/** Profile files that decide which plugins load, and therefore belong in the snapshot. */
export const PROFILE_FILES = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml'] as const

/** One package line in a release artifact manifest. */
interface ManifestPackage {
  readonly name: string
  readonly version: string
  readonly fileName: string
  readonly sha256: string
}

/** The parts of `release-manifest.json` a set is built from. */
interface ArtifactManifest {
  readonly version: string
  readonly sourceCommit: string
  readonly packages: readonly ManifestPackage[]
}

/** Where a set is built from and where it lands. */
export interface MaterializeOptions {
  /** Directory holding the artifact manifest and its tarballs. */
  readonly artifactDir: string
  /** Directory holding the profile files to snapshot. */
  readonly profileDir: string
  /** Directory the set is written to; created when absent. */
  readonly destination: string
  /** Profile files to snapshot; defaults to {@link PROFILE_FILES}. */
  readonly profileFiles?: readonly string[]
}

/**
 * Read and check an artifact manifest before any bytes are copied.
 * @param directory - artifact directory.
 * @returns the manifest fields a set needs.
 * @throws Error naming the first field that is missing or malformed.
 */
async function readManifest(directory: string): Promise<{ manifest: ArtifactManifest; bytes: Buffer }> {
  const bytes = await readFile(join(directory, ARTIFACT_MANIFEST))
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new Error(`${ARTIFACT_MANIFEST} in ${directory} is not JSON`)
  }
  const raw = parsed as Partial<ArtifactManifest>
  if (typeof raw.version !== 'string' || raw.version === '') throw new Error('artifact manifest has no version')
  if (typeof raw.sourceCommit !== 'string' || raw.sourceCommit === '') throw new Error('artifact manifest has no sourceCommit')
  if (!Array.isArray(raw.packages) || raw.packages.length === 0) throw new Error('artifact manifest lists no packages')
  for (const entry of raw.packages as readonly (Partial<ManifestPackage> | null)[]) {
    if (entry === null || typeof entry.name !== 'string' || entry.name === '') throw new Error('artifact manifest lists a package without a name')
    if (typeof entry.version !== 'string' || entry.version === '') throw new Error(`artifact manifest lists ${entry.name} without a version`)
    if (typeof entry.fileName !== 'string' || entry.fileName === '') throw new Error(`artifact manifest lists ${entry.name} without a fileName`)
    if (typeof entry.sha256 !== 'string' || entry.sha256.length !== 64) throw new Error(`artifact manifest lists ${entry.name} without a sha256`)
  }
  return { manifest: raw as ArtifactManifest, bytes }
}

/**
 * Hash the profile files that will be snapshotted.
 * @param directory - profile directory.
 * @param files - file names to read.
 * @returns digest over the files that exist, and the names that were missing.
 */
async function readProfile(directory: string, files: readonly string[]): Promise<{ digest: string; missing: readonly string[] }> {
  const present: Record<string, string> = {}
  const missing: string[] = []
  for (const name of files) {
    try {
      present[name] = await readFile(join(directory, name), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      missing.push(name)
    }
  }
  return { digest: profileDigest(present), missing }
}

/**
 * Materialize a release set from an artifact and a profile snapshot.
 *
 * The set is written once and verified before it is ever offered, because a
 * half-copied directory that still boots is worse than one that refuses: the
 * point of the set is that its identity describes bytes that were reviewed.
 * Re-materializing an existing set whose identity already matches returns it
 * unchanged instead of rewriting it.
 * @param options - artifact directory, profile directory, and destination.
 * @returns the verified set now on disk.
 * @throws Error when the source does not describe a complete set.
 */
export async function materializeSet(options: MaterializeOptions): Promise<ReleaseSet> {
  const { manifest, bytes } = await readManifest(options.artifactDir)
  const profile = await readProfile(options.profileDir, options.profileFiles ?? PROFILE_FILES)
  if (profile.missing.length === (options.profileFiles ?? PROFILE_FILES).length) {
    throw new Error(`profile directory ${options.profileDir} holds none of the expected files`)
  }
  const id = releaseSetId(manifest.version, manifest.sourceCommit, profile.digest)

  try {
    const existing = await loadSet(options.destination)
    if (existing.id === id) return existing
  } catch {
    // An absent or unusable destination is rebuilt below.
  }

  await mkdir(options.destination, { recursive: true })
  await writeFile(join(options.destination, ARTIFACT_MANIFEST), bytes)
  for (const entry of manifest.packages) {
    const source = join(options.artifactDir, entry.fileName)
    const target = join(options.destination, basename(entry.fileName))
    await copyFile(source, target)
  }
  for (const name of (options.profileFiles ?? PROFILE_FILES)) {
    if (profile.missing.includes(name)) continue
    await copyFile(join(options.profileDir, name), join(options.destination, name))
  }

  const plugins: readonly PluginPin[] = [...manifest.packages]
    .map(entry => ({ name: entry.name, version: entry.version, sha256: entry.sha256 }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const set: ReleaseSet = {
    id,
    version: manifest.version,
    sourceCommit: manifest.sourceCommit,
    manifestSha256: sha256Hex(bytes),
    profileSha256: profile.digest,
    plugins,
  }
  await writeFile(join(options.destination, SET_DESCRIPTOR), `${JSON.stringify(set, null, 2)}\n`, 'utf8')
  return loadSet(options.destination)
}

/**
 * List the tarballs an artifact directory actually carries.
 * @param directory - artifact directory.
 * @returns the file names ending in `.tgz`, sorted.
 */
export async function artifactTarballs(directory: string): Promise<readonly string[]> {
  const entries = await readdir(directory)
  const tarballs: string[] = []
  for (const name of entries) {
    if (!name.endsWith('.tgz')) continue
    const info = await stat(join(directory, name))
    if (info.isFile()) tarballs.push(name)
  }
  return tarballs.sort()
}
