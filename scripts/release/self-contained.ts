/**
 * Self-containment of a shipped release artifact.
 *
 * A dsh release packs `packages/*` and `apps/*` only. The vendored Cordis
 * framework is a separate release sequence — the nine rescoped packages under
 * `vendor/`, each on its own version line, published manually from a `vendor-*`
 * tag ([rationale](../../.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md))
 * — so a dsh tarball set never carried it. Every consumer then resolved
 * `@deepseek-ai/cordis*` from the public registry, where
 * `@deepseek-ai/cordis-plugin-include@1.1.0` exists at the same version number
 * with DIFFERENT content: the published copy predates
 * `parseEntryYaml`/`stringifyEntryYaml`, so `dsh-config-editor` and
 * `dsh-agent-preset-registry` fail to import and startup aborts with
 * `startup failed: 1 required plugin did not activate`.
 *
 * The registry is not a valid source for a name this repository builds. So a
 * release artifact must satisfy its own install closure for every
 * `@deepseek-ai/` name it references, and the only names it may leave to the
 * registry are the documented exceptions below, each pinned to an exact
 * version so the published bytes are the ones reviewed.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { acceptsNpmPlatform } from '../npm-platform.ts'
import { packedManifest } from './tarball.ts'

/** Manifest sections npm resolves when it installs a package. */
const INSTALL_SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const

/** The scope every package this repository builds carries. */
export const OWN_SCOPE = '@deepseek-ai/'

/** One package of a packed release directory, read from its tarball. */
export interface PackedPackage {
  /** Package name the tarball declares. */
  readonly name: string
  /** Package version the tarball declares. */
  readonly version: string
  /** Tarball filename inside its directory. */
  readonly fileName: string
  /** Absolute directory holding the tarball. */
  readonly directory: string
  /** The tarball's own `package.json`. */
  readonly manifest: Readonly<Record<string, unknown>>
  /** Whether npm may install this tarball on the current host. */
  readonly compatible: boolean
  /** `file:` URL a consumer manifest uses to install the tarball. */
  readonly url: string
}

/**
 * A name this repository does not build, which a release artifact therefore
 * leaves to the public registry, pinned to one exact version.
 */
export interface RegistryException {
  /** The single version the artifact accepts from the registry. */
  readonly version: string
  /** Why this release cannot ship it, and what makes the registry acceptable. */
  readonly reason: string
  /**
   * The `@deepseek-ai/` packages this exception itself pulls, name to declared
   * range. A package the artifact does not ship has no packed manifest to read,
   * so its own closure has to be declared here; that is what makes the
   * exception ledger platform-independent — every platform prebuilt a consumer
   * might resolve is named, not just the ones the packing host happened to get.
   */
  readonly dependencies: Readonly<Record<string, string>>
}

/**
 * The `@deepseek-ai/` names a shipped dsh artifact still resolves from the
 * public registry, with the reason and the exact version it accepts.
 *
 * Everything else in this scope is built by this repository. `libreoffice-kit`
 * lives in the Office kit repository, and the four `node-addon-system` platform
 * packages are native prebuilts published by `node-addon-system-release.yml`;
 * neither has a build in this checkout, so both stay registry-sourced but
 * exact-version pinned.
 */
/** Why the Office kit's packages stay registry-sourced: another repository builds them. */
const OFFICE_KIT = 'built and published by the Office kit repository, which this checkout carries no source for'

/** Why a native platform prebuilt stays registry-sourced: one runner builds each architecture. */
const NATIVE_PREBUILT = 'native platform prebuilt, optional, and only built per architecture on its own release runner'

/**
 * The five engine packages `@deepseek-ai/libreoffice-kit@0.2.3` declares as its
 * own optional dependencies, copied from its published manifest. Every one of
 * them resolves from the registry on whichever platform selects it, so all five
 * belong in the ledger even though a linux-x64 install only takes the wasm one.
 */
const OFFICE_KIT_ENGINES: Readonly<Record<string, string>> = {
  '@deepseek-ai/libreoffice-kit-darwin-arm64': '0.2.3',
  '@deepseek-ai/libreoffice-kit-darwin-x64': '0.2.3',
  '@deepseek-ai/libreoffice-kit-win32-arm64': '0.2.3',
  '@deepseek-ai/libreoffice-kit-win32-x64': '0.2.3',
  '@deepseek-ai/libreoffice-kit-wasm': '0.2.3',
}

export const REGISTRY_EXCEPTIONS: Readonly<Record<string, RegistryException>> = {
  '@deepseek-ai/libreoffice-kit': { version: '0.2.3', reason: OFFICE_KIT, dependencies: OFFICE_KIT_ENGINES },
  '@deepseek-ai/libreoffice-kit-darwin-arm64': {
    version: '0.2.3', reason: `${OFFICE_KIT}; platform prebuilt`, dependencies: {},
  },
  '@deepseek-ai/libreoffice-kit-darwin-x64': {
    version: '0.2.3', reason: `${OFFICE_KIT}; platform prebuilt`, dependencies: {},
  },
  '@deepseek-ai/libreoffice-kit-win32-arm64': {
    version: '0.2.3', reason: `${OFFICE_KIT}; platform prebuilt`, dependencies: {},
  },
  '@deepseek-ai/libreoffice-kit-win32-x64': {
    version: '0.2.3', reason: `${OFFICE_KIT}; platform prebuilt`, dependencies: {},
  },
  '@deepseek-ai/libreoffice-kit-wasm': {
    version: '0.2.3', reason: `${OFFICE_KIT}; the cross-platform fallback engine`, dependencies: {},
  },
  '@deepseek-ai/node-addon-system-darwin-arm64': { version: '0.1.2', reason: NATIVE_PREBUILT, dependencies: {} },
  '@deepseek-ai/node-addon-system-darwin-x64': { version: '0.1.2', reason: NATIVE_PREBUILT, dependencies: {} },
  '@deepseek-ai/node-addon-system-linux-arm64': { version: '0.1.2', reason: NATIVE_PREBUILT, dependencies: {} },
  '@deepseek-ai/node-addon-system-linux-x64': { version: '0.1.2', reason: NATIVE_PREBUILT, dependencies: {} },
}

/** One `@deepseek-ai/` name a packed set references without shipping. */
export interface ClosureGap {
  /** The unresolved package name. */
  readonly name: string
  /** Ranges the packed manifests declare for it, in first-seen order. */
  readonly ranges: readonly string[]
  /** Packed packages declaring it, sorted. */
  readonly consumers: readonly string[]
  /**
   * Whether a consumer declares it outside `optionalDependencies`. npm installs a
   * peer on the consumer's behalf, so a peer counts as required; an optional
   * dependency may legitimately be absent and its range is the publisher's.
   */
  readonly required: boolean
  /** The exception that admits it, when the artifact deliberately leaves it to the registry. */
  readonly exception: RegistryException | undefined
}

/**
 * Read every packed tarball in one directory.
 * @param directory - absolute directory holding `.tgz` files.
 * @returns The packages it holds, in filename order.
 */
export function readPackedDirectory(directory: string): PackedPackage[] {
  const names = readdirSync(directory).filter(name => name.endsWith('.tgz')).sort()
  return names.map((fileName) => {
    const tarball = join(directory, fileName)
    const manifest = packedManifest(tarball)
    const { name, version } = manifest
    if (typeof name !== 'string' || typeof version !== 'string') throw new Error(`${tarball} manifest lacks name/version`)
    const compatible = acceptsNpmPlatform(manifest.os, process.platform) && acceptsNpmPlatform(manifest.cpu, process.arch)
    return {
      name,
      version,
      fileName,
      directory: resolve(directory),
      manifest,
      compatible,
      url: pathToFileURL(tarball).href,
    }
  })
}

/**
 * Read a shipped artifact made of one or more packed directories.
 *
 * Directories are read by their contents rather than a pack order file: an
 * artifact merges several release sequences, and no single order describes it.
 * @param directories - absolute directories holding packed tarballs.
 * @returns Package name to packed package; a duplicate name is an error.
 */
export function packedPackages(directories: readonly string[]): Map<string, PackedPackage> {
  const packages = new Map<string, PackedPackage>()
  for (const directory of directories) {
    if (readdirSync(directory).filter(name => name.endsWith('.tgz')).length === 0) {
      throw new Error(`${directory} holds no packed tarball`)
    }
    for (const packed of readPackedDirectory(directory)) {
      const existing = packages.get(packed.name)
      if (existing !== undefined) {
        throw new Error(`${packed.name} is packed twice: ${existing.directory}/${existing.fileName} and ${packed.fileName}`)
      }
      packages.set(packed.name, packed)
    }
  }
  return packages
}

/**
 * Declared dependency names of one packed manifest.
 * @param manifest - a packed `package.json`.
 * @returns Section, name, and range for every declared dependency.
 */
function declaredDependencies(manifest: Readonly<Record<string, unknown>>): { section: string; name: string; range: string }[] {
  const declared: { section: string; name: string; range: string }[] = []
  for (const section of INSTALL_SECTIONS) {
    const dependencies = manifest[section]
    if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue
    for (const [name, range] of Object.entries(dependencies)) {
      if (typeof range === 'string') declared.push({ section, name, range })
    }
  }
  return declared
}

/**
 * Resolve the install closure of one packed entry and report every
 * `@deepseek-ai/` name the artifact does not ship.
 *
 * Only npm-resolved sections are walked: a package the artifact ships brings its
 * own dependencies, so a name present in the artifact is followed rather than
 * reported. Names outside this repository's scope are genuinely external and
 * are not this artifact's responsibility.
 * @param packages - the shipped packages by name.
 * @param entryName - the package a consumer installs first.
 * @returns Gaps in name order, each with the exceptions that admit it.
 */
export function installClosureGaps(packages: ReadonlyMap<string, PackedPackage>, entryName: string): ClosureGap[] {
  const root = packages.get(entryName)
  if (root === undefined) throw new Error(`${entryName} is not among the shipped packages`)
  const seen = new Set<string>([entryName])
  const gaps = new Map<string, { ranges: string[]; consumers: Set<string>; required: boolean }>()
  const expanded = new Set<string>()
  const admit = (name: string, range: string, required: boolean, consumer: string): void => {
    const gap = gaps.get(name) ?? { ranges: [], consumers: new Set<string>(), required: false }
    if (!gap.ranges.includes(range)) gap.ranges.push(range)
    if (required) gap.required = true
    gap.consumers.add(consumer)
    gaps.set(name, gap)
    if (expanded.has(name)) return
    expanded.add(name)
    // A package the artifact does not ship has no packed manifest here, so the
    // ledger carries its own closure. Walking it is what names every platform
    // prebuilt, including the ones this host never selects: `libreoffice-kit`
    // resolves exactly one engine, but a consumer on another platform resolves
    // a different one, and the manifest has to admit all of them up front.
    for (const [child, childRange] of Object.entries(REGISTRY_EXCEPTIONS[name]?.dependencies ?? {})) {
      admit(child, childRange, false, name)
    }
  }
  const queue = [root]
  for (const packed of queue) {
    for (const { section, name, range } of declaredDependencies(packed.manifest)) {
      const target = name.startsWith('npm:') ? name.slice(4).split('@')[0] ?? '' : name
      if (!target.startsWith(OWN_SCOPE)) continue
      const shipped = packages.get(target)
      if (shipped !== undefined) {
        if (!seen.has(target)) {
          seen.add(target)
          queue.push(shipped)
        }
        continue
      }
      admit(target, range, section !== 'optionalDependencies', `${packed.name}@${packed.version}`)
    }
  }
  return [...gaps]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, gap]) => ({
      name,
      ranges: gap.ranges,
      consumers: [...gap.consumers].sort(),
      required: gap.required,
      exception: REGISTRY_EXCEPTIONS[name],
    }))
}

/**
 * Refuse an artifact whose install closure reaches the registry for a name this
 * repository builds, or that admits a REQUIRED exception at any version but the
 * pinned one.
 *
 * A required exception must be exact: a `~` range on a name this repository
 * builds is precisely the declaration that shipped the wrong
 * `cordis-plugin-include`. An optional exception keeps the publisher's range,
 * because the artifact does not claim to supply it — the gate's install-time
 * check still pins the version it actually resolved.
 * @param packages - the shipped packages by name.
 * @param entryName - the package a consumer installs first.
 * @returns The gaps the artifact deliberately leaves to the registry.
 * @throws When a gap has no exception, or a required range is not the exact pinned version.
 */
export function assertSelfContained(
  packages: ReadonlyMap<string, PackedPackage>, entryName: string,
): ClosureGap[] {
  const gaps = installClosureGaps(packages, entryName)
  const refused = gaps.filter(gap => gap.exception === undefined)
  const inexact = gaps.filter((gap) => {
    if (gap.exception === undefined || !gap.required) return false
    const pinned = gap.exception.version
    return gap.ranges.some(range => range !== pinned && range !== `=${pinned}`)
  })
  const admitted = new Set(gaps.map(gap => gap.name))
  const undeclared = ledgerProblems(packages, admitted)
  if (refused.length > 0 || inexact.length > 0 || undeclared.length > 0) {
    const lines = [exitDetail(refused), inexactDetail(inexact), undeclared.join('\n')].filter(line => line !== '')
    throw new Error(`release artifact is not self-contained:\n${lines.join('\n')}`)
  }
  return gaps
}

/**
 * Check the exception ledger against the artifact both ways: every package an
 * exception pulls must itself be shipped or declared, and every declared
 * exception must be reachable. A ledger that drifts from the artifact stops
 * being evidence, and "no registry source is unaccounted for" is the claim the
 * manifest makes to the person installing it.
 * @param packages - the shipped packages by name.
 * @param admitted - the `@deepseek-ai/` names the closure reached.
 * @returns The ledger's own defects, rendered for the operator.
 */
function ledgerProblems(packages: ReadonlyMap<string, PackedPackage>, admitted: ReadonlySet<string>): string[] {
  const problems: string[] = []
  for (const [name, exception] of Object.entries(REGISTRY_EXCEPTIONS)) {
    for (const child of Object.keys(exception.dependencies)) {
      if (packages.has(child) || REGISTRY_EXCEPTIONS[child] !== undefined) continue
      problems.push(`  exception ${name} pulls ${child}, which is neither shipped nor declared as an exception`)
    }
  }
  const stale = Object.keys(REGISTRY_EXCEPTIONS)
    .filter(name => !packages.has(name) && !admitted.has(name))
    .sort()
  if (stale.length > 0) {
    problems.push(`  ${String(stale.length)} declared exception(s) no shipped package reaches; drop them from the ledger:`)
    for (const name of stale) problems.push(`  ${name}`)
  }
  return problems
}

/** How many declaring packages to name before summarising the rest. */
const CONSUMERS_SHOWN = 4

/** Render the unconceded gaps as the operator needs to read them. */
function exitDetail(gaps: readonly ClosureGap[]): string {
  if (gaps.length === 0) return ''
  const lines = [`  ${String(gaps.length)} @deepseek-ai package(s) resolve from the public registry instead of this artifact:`]
  for (const gap of gaps) {
    const shown = gap.consumers.slice(0, CONSUMERS_SHOWN)
    const rest = gap.consumers.length - shown.length
    const consumers = rest === 0 ? shown.join(', ') : `${shown.join(', ')} and ${String(rest)} more`
    lines.push(`  ${gap.name} ${gap.ranges.join(', ')}`)
    lines.push(`    required by: ${consumers}`)
  }
  lines.push('  Ship them in the artifact (the vendored framework and the native entry are built in this repository),')
  lines.push(`  or record a RegistryException in ${import.meta.filename} naming the exact version and the reason.`)
  return lines.join('\n')
}

/** Render exceptions declared at a version other than the pinned one. */
function inexactDetail(gaps: readonly ClosureGap[]): string {
  if (gaps.length === 0) return ''
  const lines = ['  a REQUIRED registry exception must be pinned to its exact version:']
  for (const gap of gaps) {
    lines.push(`  ${gap.name} declares ${gap.ranges.join(', ')} but the exception pins ${gap.exception?.version ?? '?'}`)
  }
  return lines.join('\n')
}

/** One `@deepseek-ai/` package the artifact deliberately resolves from the registry. */
export interface RegistrySourced {
  /** Package name. */
  readonly name: string
  /** The exact version the artifact accepts. */
  readonly version: string
  /** The exception's stated reason. */
  readonly reason: string
  /** `resolved` the install recorded, when the gate could read it. */
  readonly resolved: string | undefined
  /** `integrity` the install recorded, when the gate could read it. */
  readonly integrity: string | undefined
}

/**
 * Order every tarball in an artifact so each package follows the packages it
 * needs, which is what `publish-order.txt` promises its readers.
 *
 * The family's own publish order is a preference, not the answer: an artifact
 * carries packages from sequences the family knows nothing about (the vendored
 * framework, the native entry), and a list that omits them is worse than no list
 * at all — an installer working from it silently leaves them out.
 * @param packages - every package the artifact ships, by name.
 * @param preferred - the family's own order, used to break ties.
 * @returns Tarball filenames, dependencies first, covering every shipped package.
 */
export function publishOrder(packages: ReadonlyMap<string, PackedPackage>, preferred: readonly string[]): string[] {
  const rank = new Map(preferred.flatMap((name, index) => packages.has(name) ? [[name, index] as const] : []))
  const compare = (left: string, right: string): number => {
    const leftRank = rank.get(left) ?? -1
    const rightRank = rank.get(right) ?? -1
    return leftRank === rightRank ? left.localeCompare(right) : leftRank - rightRank
  }
  const needs = new Map<string, Set<string>>()
  for (const [name, packed] of packages) {
    needs.set(name, new Set(declaredDependencies(packed.manifest)
      .map(({ name: declared }) => declared.startsWith('npm:') ? declared.slice(4).split('@')[0] ?? '' : declared)
      .filter(declared => packages.has(declared) && declared !== name)))
  }
  const order: string[] = []
  const emitted = new Set<string>()
  const remaining = new Set(packages.keys())
  while (remaining.size > 0) {
    const ready = [...remaining].filter(name => [...(needs.get(name) ?? [])].every(dependency => emitted.has(dependency)))
    // A cycle in the declared graph leaves nothing ready; emit the next name anyway
    // and keep going, because a complete list beats a truncated one.
    const next = (ready.length > 0 ? ready : [...remaining]).sort(compare)[0]
    if (next === undefined) break
    order.push(next)
    emitted.add(next)
    remaining.delete(next)
  }
  // The file names tarballs, not packages: it is the installer's copy list.
  return order.map((name) => {
    const packed = packages.get(name)
    if (packed === undefined || !packed.fileName.endsWith('.tgz')) throw new Error(`${name} has no tarball to list`)
    return packed.fileName
  })
}

/** One `@deepseek-ai/` tarball an install fetched from a registry. */
export interface RegistryFetch {
  /** The archive URL npm fetched. */
  readonly url: string
  /** The version npm picked. */
  readonly version: string | undefined
}

/**
 * Find every `@deepseek-ai/` TARBALL an npm install fetched from a registry.
 *
 * The install runs with `--loglevel=http`, so every request is one line. Only
 * archive URLs count: npm also reads a package's metadata document to resolve a
 * range, and caching that document installs nothing. What this gate refuses is a
 * package whose bytes came from somewhere other than the artifact — which is how
 * the same-version `cordis-plugin-include` got in.
 * @param log - captured npm output, which carries the http lines.
 * @returns Package name to the archive npm fetched, in first-seen order.
 */
export function registryFetches(log: string): Map<string, RegistryFetch> {
  const fetches = new Map<string, RegistryFetch>()
  for (const line of log.split(/\r?\n/u)) {
    const url = /npm http fetch \w+ \d+ (\S+)/u.exec(line)?.[1]
    if (url === undefined) continue
    if (!/\.tgz$/u.test(url) || !url.includes('/-/')) continue
    const name = registryPackageName(url)
    if (name === undefined || !name.startsWith(OWN_SCOPE)) continue
    if (!fetches.has(name)) fetches.set(name, { url, version: packageVersionFromUrl(url) })
  }
  return fetches
}

/**
 * Read the package name out of an npm archive URL.
 * @param url - an `http fetch` target, with or without `@scope%2fname` encoding.
 * @returns The package name, or `undefined` when the URL is not a package archive.
 */
export function registryPackageName(url: string): string | undefined {
  const withoutOrigin = url.replace(/^https?:\/\/[^/]+\//u, '')
  const withoutQuery = withoutOrigin.split('?')[0] ?? ''
  const path = withoutQuery.replace(/\/-\/.*$/u, '')
  const parts = decodeURIComponent(path).split('/').filter(part => part !== '')
  const [first, second] = parts
  if (first === undefined) return undefined
  return first.startsWith('@') ? `${first}/${second ?? ''}` : first
}

/** One `@deepseek-ai/` package an isolated install placed under `node_modules`. */
export interface InstalledOwnPackage {
  /** Package name, read from the install's own lockfile. */
  readonly name: string
  /** Installed version. */
  readonly version: string
  /** Where npm got the bytes: a `file:` tarball of the artifact, or a registry URL. */
  readonly resolved: string
  /** Subresource integrity npm recorded, when it recorded one. */
  readonly integrity: string | undefined
}

/**
 * Read every `@deepseek-ai/` package an isolated install actually placed.
 *
 * The install writes `node_modules/.package-lock.json` with the `resolved` URL of
 * every package it linked, so this reads what npm DID rather than what the log
 * said — a cache hit installs bytes from somewhere other than the artifact just
 * as a network fetch does, and the lockfile names the source either way.
 * @param consumerRoot - the throwaway consumer directory.
 * @returns Package name to its installed identity, in name order.
 */
export function installedOwnPackages(consumerRoot: string): Map<string, InstalledOwnPackage> {
  const lockPath = join(consumerRoot, 'node_modules', '.package-lock.json')
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { packages?: Record<string, { version?: string; resolved?: string; integrity?: string }> }
  const installed = new Map<string, InstalledOwnPackage>()
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const marker = 'node_modules/'
    const at = path.lastIndexOf(marker)
    if (at === -1) continue
    const name = path.slice(at + marker.length)
    if (!name.startsWith(OWN_SCOPE)) continue
    installed.set(name, {
      name,
      version: entry.version ?? '',
      resolved: entry.resolved ?? '',
      integrity: entry.integrity,
    })
  }
  return new Map([...installed].sort(([left], [right]) => left.localeCompare(right)))
}

/**
 * Assert the isolated install took every `@deepseek-ai/` package from the
 * artifact, except the recorded exceptions at their pinned version.
 *
 * This is the release's self-containment claim checked against what npm did, not
 * against what the manifests asked for: a required package resolved from a
 * registry fails here even when its version string matches, because a
 * same-version registry copy may be different content.
 * @param consumerRoot - the throwaway consumer directory.
 * @param packages - the shipped packages by name.
 * @returns The exceptions the install resolved, with the source npm recorded.
 * @throws When an installed name is neither shipped nor an exception, a shipped
 * name is missing or came from elsewhere, or an exception resolved another version.
 */
export function assertNoOwnRegistryFallback(
  consumerRoot: string, packages: ReadonlyMap<string, PackedPackage>,
): RegistrySourced[] {
  const installed = installedOwnPackages(consumerRoot)
  const problems: string[] = []
  const sourced: RegistrySourced[] = []
  for (const [name, found] of installed) {
    const shipped = packages.get(name)
    if (shipped !== undefined) {
      if (!found.resolved.startsWith('file:')) {
        problems.push(`${name}@${found.version} came from ${found.resolved || '(unrecorded source)'}; the artifact ships it`)
      }
      continue
    }
    const exception = REGISTRY_EXCEPTIONS[name]
    if (exception === undefined) {
      problems.push(`${name}@${found.version} is not in the artifact and is not a recorded exception <- ${found.resolved}`)
      continue
    }
    if (found.version !== exception.version) {
      problems.push(`${name} resolved ${found.version}, but the artifact pins ${exception.version}`)
      continue
    }
    sourced.push({
      name,
      version: found.version,
      reason: exception.reason,
      resolved: found.resolved,
      integrity: found.integrity,
    })
  }
  for (const [name, shipped] of packages) {
    // A foreign-platform package is an optional dependency of the consumer, so npm
    // skipping it is correct; only the host's own packages must actually appear.
    if (shipped.compatible && !installed.has(name)) problems.push(`${name} is in the artifact but the install did not place it`)
  }
  if (problems.length > 0) {
    throw new Error(
      `the isolated install did not come from the artifact alone:\n  ${problems.join('\n  ')}\n`
      + 'Ship the package in the artifact, or record a RegistryException naming its exact version and the reason.',
    )
  }
  return sourced
}

/**
 * Read the version out of an npm archive URL.
 * @param url - an `http fetch` target.
 * @returns The version segment, or `undefined` when the URL carries none.
 */
export function packageVersionFromUrl(url: string): string | undefined {
  const match = /\/-\/[^/]*?-(\d+\.\d+\.\d+[^/]*)\.tgz$/u.exec(url)
  return match?.[1]
}

/** One package of the release manifest, as the artifact ships or sources it. */
export interface ManifestPackage {
  /** Schema 2 graph identity preserves versions and peer contexts independently. */
  readonly id?: string
  readonly locator?: string
  readonly name: string
  readonly version: string
  readonly fileName: string
  readonly bytes: number
  readonly sha256: string
  /** `artifact` when the tarball is in the release set, `registry` when it is a recorded exception. */
  readonly source: 'artifact' | 'registry'
  /** Why a `registry` package is not shipped. */
  readonly reason?: string
  /** `resolved` the gate install recorded for a `registry` package. */
  readonly resolved?: string
  /** `integrity` the gate install recorded for a `registry` package. */
  readonly integrity?: string
}

/** The `release-manifest.json` a release artifact ships beside its tarballs. */
export interface ReleaseManifest {
  readonly schemaVersion: 1 | 2
  /** Complete product graph, with per-target material coverage and separate runtime evidence. */
  readonly closure?: Readonly<Record<string, unknown>>
  readonly product: string
  readonly version: string
  readonly sourceCommit: string
  readonly buildTime: string
  readonly packageCount: number
  readonly totalBytes: number
  readonly sha256SumsFile: string
  readonly sha256SumsSha256: string
  readonly selfContained: boolean
  readonly registryExceptions: readonly { name: string; version: string; reason: string }[]
  readonly verification: Readonly<Record<string, unknown>>
  readonly packages: readonly ManifestPackage[]
}
