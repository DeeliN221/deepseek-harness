/** Reading release sets off disk, and refusing the ones that do not verify. @module @deepseek-ai/dsh-release-ledger/inventory */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from './digest.ts'
import { releaseSetId } from './release-set.ts'
import type { PluginPin, ReleaseSet } from './types.ts'

/** Filename of the descriptor a materialized set carries at its root. */
export const SET_DESCRIPTOR = 'release-set.json'

/** Filename of the artifact manifest a set is verified against. */
export const ARTIFACT_MANIFEST = 'release-manifest.json'

/** One directory that could not be read as a release set. */
export interface RejectedSet {
  /** Absolute directory that was inspected. */
  readonly directory: string
  /** Why the directory is not usable, in one sentence. */
  readonly reason: string
}

/** Everything found under an inventory root. */
export interface Inventory {
  /** Verified sets, sorted by identity. */
  readonly sets: readonly ReleaseSet[]
  /** Directories that were present but not usable. */
  readonly rejected: readonly RejectedSet[]
}

/**
 * Read one descriptor without trusting it.
 * @param value - parsed JSON from a set descriptor.
 * @returns the set it describes, or a sentence saying what is wrong.
 */
function asSet(value: unknown): ReleaseSet | string {
  if (typeof value !== 'object' || value === null) return 'descriptor is not an object'
  const raw = value as Partial<ReleaseSet>
  if (typeof raw.version !== 'string' || raw.version === '') return 'descriptor has no version'
  if (typeof raw.sourceCommit !== 'string' || raw.sourceCommit === '') return 'descriptor has no sourceCommit'
  if (typeof raw.manifestSha256 !== 'string' || raw.manifestSha256 === '') return 'descriptor has no manifestSha256'
  if (typeof raw.profileSha256 !== 'string' || raw.profileSha256 === '') return 'descriptor has no profileSha256'
  if (!Array.isArray(raw.plugins)) return 'descriptor has no plugins'
  for (const pin of raw.plugins as readonly (Partial<PluginPin> | null)[]) {
    if (pin === null || typeof pin.name !== 'string' || pin.name === '') return 'descriptor pins a package without a name'
    if (typeof pin.version !== 'string' || pin.version === '') return `descriptor pins ${pin.name} without a version`
    if (typeof pin.sha256 !== 'string' || pin.sha256.length !== 64) return `descriptor pins ${pin.name} without a sha256`
  }
  const id = releaseSetId(raw.version, raw.sourceCommit, raw.profileSha256)
  if (raw.id !== undefined && raw.id !== id) return `descriptor id ${raw.id} does not match its own facts (${id})`
  return {
    id,
    version: raw.version,
    sourceCommit: raw.sourceCommit,
    manifestSha256: raw.manifestSha256,
    profileSha256: raw.profileSha256,
    plugins: [...(raw.plugins as readonly PluginPin[])].sort((left, right) => left.name.localeCompare(right.name)),
  }
}

/**
 * Load and verify one materialized set.
 *
 * Verification is not a formality: an artifact whose manifest digest does not
 * match its descriptor is a half-copied or hand-edited directory, and switching
 * to it would install bytes nobody reviewed. It therefore fails here rather than
 * at startup.
 * @param directory - absolute directory holding the descriptor and the artifact.
 * @returns the verified set.
 * @throws Error naming the first problem found.
 */
export async function loadSet(directory: string): Promise<ReleaseSet> {
  let text: string
  try {
    text = await readFile(join(directory, SET_DESCRIPTOR), 'utf8')
  } catch {
    throw new Error(`no ${SET_DESCRIPTOR} in ${directory}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${SET_DESCRIPTOR} in ${directory} is not JSON`)
  }
  const set = asSet(parsed)
  if (typeof set === 'string') throw new Error(`${directory}: ${set}`)

  let artifact: Buffer
  try {
    artifact = await readFile(join(directory, ARTIFACT_MANIFEST))
  } catch {
    throw new Error(`no ${ARTIFACT_MANIFEST} in ${directory}`)
  }
  const actual = sha256Hex(artifact)
  if (actual !== set.manifestSha256) {
    throw new Error(`${directory}: ${ARTIFACT_MANIFEST} is ${actual}, descriptor claims ${set.manifestSha256}`)
  }
  return set
}

/**
 * Discover every usable set under a root, reporting the rest.
 *
 * A missing root is an empty inventory rather than an error, because a device
 * that has never switched has no sets yet and still has to render a panel. A
 * broken directory is reported and skipped: one bad copy must not hide the sets
 * that would still boot.
 * @param root - absolute directory holding one subdirectory per set.
 * @returns verified sets plus the directories that were rejected.
 */
export async function discoverSets(root: string): Promise<Inventory> {
  let entries: readonly string[]
  try {
    entries = (await readdir(root, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sets: [], rejected: [] }
    throw error
  }
  const sets: ReleaseSet[] = []
  const rejected: RejectedSet[] = []
  for (const name of entries) {
    const directory = join(root, name)
    try {
      sets.push(await loadSet(directory))
    } catch (error) {
      rejected.push({ directory, reason: (error as Error).message })
    }
  }
  return { sets, rejected }
}
