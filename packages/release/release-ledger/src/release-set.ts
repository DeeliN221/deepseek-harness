/** Release-set identity and the device allowlist that may only subset it. @module @deepseek-ai/dsh-release-ledger/release-set */

import type { DeviceAllowlist, PluginPin, ReleaseSet } from './types.ts'

/** Shortest commit prefix the identity keeps. */
const COMMIT_PREFIX = 8

/** Shortest profile digest prefix the identity keeps. */
const PROFILE_PREFIX = 8

/**
 * Build the stable identity of one release set.
 *
 * Two devices agree on a set exactly when these three components agree, so the
 * identity keeps the product version readable and the commit and profile
 * digests short enough to compare by eye.
 * @param version - product version the artifact declares.
 * @param sourceCommit - commit the artifact was built from.
 * @param profileSha256 - digest of the profile snapshot the set was validated with.
 * @returns `<version>-<commit[:8]>-<profile[:8]>`.
 */
export function releaseSetId(version: string, sourceCommit: string, profileSha256: string): string {
  if (version === '') throw new Error('release set needs a product version')
  if (sourceCommit.length < COMMIT_PREFIX) throw new Error(`source commit is shorter than ${COMMIT_PREFIX}: ${sourceCommit}`)
  if (profileSha256.length < PROFILE_PREFIX) throw new Error(`profile digest is shorter than ${PROFILE_PREFIX}: ${profileSha256}`)
  return `${version}-${sourceCommit.slice(0, COMMIT_PREFIX)}-${profileSha256.slice(0, PROFILE_PREFIX)}`
}

/**
 * Index a set's roster by package name.
 * @param set - the set to index.
 * @returns name to pin, for every package the set carries.
 */
export function rosterOf(set: ReleaseSet): ReadonlyMap<string, PluginPin> {
  const roster = new Map<string, PluginPin>()
  for (const pin of set.plugins) {
    if (roster.has(pin.name)) throw new Error(`release set ${set.id} pins ${pin.name} twice`)
    roster.set(pin.name, pin)
  }
  return roster
}

/**
 * Resolve the packages a device actually loads.
 *
 * The allowlist is the only permitted device-local difference: it removes
 * packages from the set's roster and can never add one. Admitted names are
 * returned in roster order so two devices with the same allowlist install in
 * the same order.
 * @param set - the set being switched to.
 * @param allowlist - the device's admitted package names.
 * @returns the pins this device loads.
 * @throws Error naming every admitted package the set does not carry, and every duplicate.
 */
export function admittedPlugins(set: ReleaseSet, allowlist: DeviceAllowlist): readonly PluginPin[] {
  const roster = rosterOf(set)
  const seen = new Set<string>()
  const unknown: string[] = []
  for (const name of allowlist.plugins) {
    if (seen.has(name)) throw new Error(`device allowlist names ${name} twice`)
    seen.add(name)
    if (!roster.has(name)) unknown.push(name)
  }
  if (unknown.length > 0) {
    throw new Error(`device allowlist admits packages outside release set ${set.id}: ${unknown.join(', ')}`)
  }
  return set.plugins.filter(pin => seen.has(pin.name))
}

/**
 * List the packages the allowlist drops.
 *
 * A dropped package is reported, never silently ignored: the panel shows it as
 * "not installed here (allowlist)", which is how two devices stay equal in
 * everything except this list.
 * @param set - the set being switched to.
 * @param allowlist - the device's admitted package names.
 * @returns names the set carries but this device does not load, sorted.
 */
export function filteredPlugins(set: ReleaseSet, allowlist: DeviceAllowlist): readonly string[] {
  const admitted = new Set(admittedPlugins(set, allowlist).map(pin => pin.name))
  return set.plugins
    .filter(pin => !admitted.has(pin.name))
    .map(pin => pin.name)
    .sort()
}

/**
 * Decide whether two devices run the same thing apart from their allowlists.
 * @param left - a set and the packages one device loads.
 * @param right - a set and the packages another device loads.
 * @returns `null` when they agree, otherwise a sentence naming the difference.
 */
export function describeDivergence(
  left: { readonly set: ReleaseSet; readonly allowlist: DeviceAllowlist },
  right: { readonly set: ReleaseSet; readonly allowlist: DeviceAllowlist },
): string | null {
  if (left.set.id !== right.set.id) return `release set differs: ${left.set.id} versus ${right.set.id}`
  if (left.set.manifestSha256 !== right.set.manifestSha256) return 'artifact manifest digest differs'
  if (left.set.profileSha256 !== right.set.profileSha256) return 'profile snapshot digest differs'
  const leftAdmitted = admittedPlugins(left.set, left.allowlist).map(pin => pin.name)
  const rightAdmitted = admittedPlugins(right.set, right.allowlist).map(pin => pin.name)
  const onlyLeft = leftAdmitted.filter(name => !rightAdmitted.includes(name))
  const onlyRight = rightAdmitted.filter(name => !leftAdmitted.includes(name))
  if (onlyLeft.length > 0 || onlyRight.length > 0) {
    return `allowlists differ: only one side loads ${[...onlyLeft, ...onlyRight].sort().join(', ')}`
  }
  return null
}
