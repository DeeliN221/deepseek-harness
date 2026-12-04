/** Freeze all product roots and their runtime closure into verified local archives and target graphs. */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { load as parse } from 'js-yaml'
import { satisfies } from 'semver'
import { capture } from './process.ts'
import { validateProductArchive } from './offline-install.mjs'
import { readPackedDirectory } from './self-contained.ts'

/** Declared material target; runtime verification is recorded separately. */
export interface ProductTarget {
  readonly id: string
  readonly platform: string
  readonly arch: string
  readonly libc?: string
}
/** One identity retains its exact locator, payload and source evidence. */
export interface ProductNode {
  readonly id: string
  readonly locator: string
  readonly name: string
  readonly version: string
  readonly archivePrefix: string
  readonly artifact: string
  readonly bytes: number
  readonly sha256: string
  readonly source: {
    readonly kind: 'workspace' | 'registry'
    readonly url?: string
    readonly integrity?: string
    readonly gitHead?: string
    readonly commit?: string
    readonly patchHash?: string
    readonly metadataSha256?: string
    readonly metadataFile?: string
    readonly patchFile?: string
    readonly nativeAudit?: Readonly<Record<string, unknown>>
  }
}
/** Selected direct edges and unambiguous root links for one target. */
export interface ProductGraph extends ProductTarget {
  readonly roots: Record<string, string>
  readonly fallbacks: Record<string, string>
  readonly packages: Record<string, { dependencies: Record<string, string> }>
  readonly excluded: { consumer: string; name: string; reason: string }[]
}
/** Immutable closure inputs, delivery bytes and all declared target graphs. */
export interface ProductClosure {
  readonly schemaVersion: 1
  readonly sourceCommit: string
  readonly lockFile: 'sources/pnpm-lock.yaml'
  readonly lockSha256: string
  readonly installerSha256: string
  readonly observerSha256: string
  readonly nodes: ProductNode[]
  readonly targets: ProductGraph[]
}
interface Manifest {
  name: string
  version: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  os?: string[]
  cpu?: string[]
  libc?: string[]
}
interface Snapshot {
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}
interface PackageRecord {
  resolution?: { integrity?: string; tarball?: string }
  os?: string[]
  cpu?: string[]
  libc?: string[]
}
interface Importer {
  dependencies?: Record<string, { version: string; specifier: string }>
  optionalDependencies?: Record<string, { version: string; specifier: string }>
  devDependencies?: Record<string, { version: string; specifier: string }>
}
interface Lock {
  packages: Record<string, PackageRecord>
  snapshots: Record<string, Snapshot>
  importers: Record<string, Importer>
  patchedDependencies?: Record<string, string>
}
interface SourceNode {
  node: ProductNode
  manifest: Manifest
  snapshot?: Snapshot
  importer?: Importer
  directory?: string
}
export const PRODUCT_CLOSURE_FILE = 'product-closure.json'
export const PRODUCT_TARGETS: readonly ProductTarget[] = [
  { id: 'linux-x64-glibc', platform: 'linux', arch: 'x64', libc: 'glibc' },
  { id: 'linux-x64-musl', platform: 'linux', arch: 'x64', libc: 'musl' },
  { id: 'linux-arm64-glibc', platform: 'linux', arch: 'arm64', libc: 'glibc' },
  { id: 'linux-arm64-musl', platform: 'linux', arch: 'arm64', libc: 'musl' },
  { id: 'darwin-x64', platform: 'darwin', arch: 'x64' },
  { id: 'darwin-arm64', platform: 'darwin', arch: 'arm64' },
]
export function bytesSha256(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
function accepted(values: string[] | undefined, actual: string): boolean {
  if (!values?.length) return true
  if (values.includes(`!${actual}`)) return false
  const allowed = values.filter(value => !value.startsWith('!'))
  return !allowed.length || allowed.includes(actual) || allowed.includes('any')
}
export function supportsTarget(manifest: Pick<Manifest, 'os' | 'cpu' | 'libc'>, target: ProductTarget): boolean {
  return accepted(manifest.os, target.platform) && accepted(manifest.cpu, target.arch) && accepted(manifest.libc, target.libc ?? '')
}
/** Preserve npm aliases and pnpm peer/patch contexts rather than merging a package by name. */
export function snapshotLocator(alias: string, reference: string): string {
  const ref = reference.startsWith('npm:') ? reference.slice(4) : reference
  if ((ref.split('(')[0] ?? '').lastIndexOf('@') > 0) return ref
  return `${alias}@${ref}`
}
function identity(locator: string): { name: string; version: string; base: string } {
  const base = locator.split('(')[0] ?? '', split = base.lastIndexOf('@')
  if (split <= 0) throw new Error(`Invalid frozen dependency locator ${locator}`)
  return { name: base.slice(0, split), version: base.slice(split + 1), base }
}
function archiveUrl(name: string,
  version: string): string { return `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz` }
async function download(url: string): Promise<Uint8Array> {
  const address = new URL(url)
  if (address.protocol !== 'https:' || address.username || address.password) throw new Error('Product source must be credential-free HTTPS')
  const response = await fetch(address, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) {
    throw new Error(`Official product source unavailable: ${address.origin}${address.pathname} (${String(response.status)})`)
  }
  return new Uint8Array(await response.arrayBuffer())
}
export function verifyIntegrity(bytes: Uint8Array, integrity: string): void {
  const valid = integrity.split(/\s+/u).some((part) => {
    const split = part.indexOf('-'), algorithm = part.slice(0, split), digest = part.slice(split + 1)
    return ['sha512', 'sha256'].includes(algorithm) && createHash(algorithm).update(bytes).digest('base64') === digest
  })
  if (!valid) throw new Error('Official product archive integrity mismatch')
}

/** Build a complete graph, obtaining bytes exclusively from built internal archives or frozen official sources. */
export async function createProductClosure(options: {
  readonly root: string
  readonly destination: string
  readonly sourceCommit: string
  readonly targets?: readonly ProductTarget[]
  readonly sourceCache?: string
  readonly fetchBytes?: (url: string) => Promise<Uint8Array>
}): Promise<ProductClosure> {
  const { root, destination, sourceCommit } = options, fetchSource = options.fetchBytes ?? download
  const fetches = new Map<string, Promise<Uint8Array>>()
  if (options.sourceCache) mkdirSync(options.sourceCache, { recursive: true })
  const fetchBytes = (url: string): Promise<Uint8Array> => {
    const old = fetches.get(url)
    if (old) return old
    const promise = (async () => {
      const path = options.sourceCache ? join(options.sourceCache, bytesSha256(Buffer.from(url))) : undefined
      if (path && existsSync(path)) return readFileSync(path)
      const bytes = await fetchSource(url)
      if (path) writeFileSync(path, bytes)
      return bytes
    })()
    fetches.set(url, promise); return promise
  }
  const lockBytes = readFileSync(join(root, 'pnpm-lock.yaml')), lock = parse(lockBytes.toString()) as Lock
  const patches = (parse(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')) as { patchedDependencies?: Record<string,
    string> }).patchedDependencies ?? {}
  const packed = readPackedDirectory(destination), internal = new Map(packed.map(value => [value.name, value]))
  const importers = new Map<string, { directory: string; importer: Importer; manifest: Manifest }>()
  for (const [directory, importer] of Object.entries(lock.importers)) {
    const path = resolve(root, directory, 'package.json')
    if (!existsSync(path)) continue
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as Manifest
    importers.set(manifest.name, { directory, importer, manifest })
  }
  mkdirSync(join(destination, 'payloads'), { recursive: true })
  mkdirSync(join(destination, 'sources'), { recursive: true })
  copyFileSync(join(root, 'pnpm-lock.yaml'), join(destination, 'sources/pnpm-lock.yaml'))
  const nodes = new Map<string, Promise<SourceNode>>(), shipped = new Map<string, ProductNode>()
  const store = (locator: string, manifest: Manifest, bytes: Uint8Array, source: ProductNode['source'],
    archivePrefix = 'package'): ProductNode => {
    const sha256 = bytesSha256(bytes), id = bytesSha256(Buffer.from(`${locator}\n${sha256}`)), artifact = `payloads/${sha256}.tgz`
    writeFileSync(join(destination, artifact), bytes)
    const node = { id, locator, name: manifest.name, version: manifest.version, archivePrefix, artifact, sha256,
      bytes: bytes.byteLength, source }
    shipped.set(id, node)
    return node
  }
  const load = (locator: string): Promise<SourceNode> => {
    const old = nodes.get(locator)
    if (old) return old
    const promise = (async (): Promise<SourceNode> => {
      if (locator.startsWith('workspace:')) {
        const name = locator.slice('workspace:'.length), value = internal.get(name)
        if (!value) throw new Error(`Product is missing same-source workspace archive ${name}; pack it before closure collection`)
        const info = importers.get(name)
        if (!info) throw new Error(`Product workspace archive has no frozen importer: ${name}`)
        const manifest = value.manifest as unknown as Manifest
        return { node: store(locator, manifest, readFileSync(join(value.directory, value.fileName)), { kind: 'workspace',
          commit: sourceCommit }), manifest, importer: info.importer, directory: info.directory }
      }
      const { name, version, base } = identity(locator), record = lock.packages[base], snapshot = lock.snapshots[locator]
      let integrity = record?.resolution?.integrity, url = record?.resolution?.tarball ?? archiveUrl(name, version),
        gitHead: string | undefined, metadataSha256: string | undefined, metadataFile: string | undefined
      if (!record || !snapshot) {
        // These four workspace links are independently released native payloads.
        // Freeze exact official metadata; never pack empty foreign source directories.
        const workspace = importers.get(name)
        if (!/^@deepseek-ai\/node-addon-system-(?:linux|darwin)-(?:x64|arm64)$/u.test(name) ||
          workspace?.manifest.version !== version) throw new Error(`Frozen lock has no runtime snapshot for ${locator}`)
        const metadataBytes = await fetchBytes(`https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`)
        metadataSha256 = bytesSha256(metadataBytes)
        metadataFile = `sources/${metadataSha256}.json`
        writeFileSync(join(destination, metadataFile), metadataBytes)
        const metadata = JSON.parse(Buffer.from(metadataBytes).toString()) as {
          name: string
          version: string
          dist?: { integrity?: string; tarball?: string }
          gitHead?: string
          dependencies?: object
          optionalDependencies?: object
          peerDependencies?: object
        }
        if (metadata.name !== name || metadata.version !== version || Object.keys(metadata.dependencies ?? {}).length ||
          Object.keys(metadata.optionalDependencies ?? {}).length ||
          Object.keys(metadata.peerDependencies ?? {}).length) throw new Error(`Native official source identity is incomplete: ${base}`)
        integrity = metadata.dist?.integrity; url = metadata.dist?.tarball ?? url; gitHead = metadata.gitHead
      }
      if (!integrity) throw new Error(`Frozen official integrity missing for ${locator}`)
      const bytes = await fetchBytes(url)
      verifyIntegrity(bytes, integrity)
      const scratch = mkdtempSync(join(tmpdir(), 'dsh-product-source-'))
      try {
        const upstream = join(scratch, 'upstream.tgz'); writeFileSync(upstream, bytes)
        const entries = capture('tar', ['-tzf', upstream]).split(/\r?\n/u)
        const manifests = entries.filter(path => /^[^/\\\r\n]+\/package\.json$/u.test(path))
        if (manifests.length !== 1) throw new Error(`Official product archive has no unique root manifest: ${locator}`)
        const manifestMember = manifests[0]
        if (!manifestMember) throw new Error(`Official product manifest is absent: ${locator}`)
        const archivePrefix = manifestMember.split('/')[0]
        if (!archivePrefix) throw new Error(`Official product archive prefix is absent: ${locator}`)
        validateProductArchive(bytes, archivePrefix)
        let manifest = JSON.parse(capture('tar', ['-xOzf', upstream, manifestMember])) as Manifest
        // Some official publications spell the manifest version with a leading `v`
        // while their registry metadata (and therefore the frozen locator) does not.
        const declaredVersion = manifest.version.replace(/^v(?=\d)/u, '')
        if (manifest.name !== name || declaredVersion !== version) throw new Error(`Official product identity mismatch: ${base}`)
        let nativeAudit: Readonly<Record<string, unknown>> | undefined
        if (metadataSha256) {
          const workspace = importers.get(name)
          if (!workspace) throw new Error(`Native frozen workspace is absent: ${name}`)
          const sourcePrebuild = readFileSync(join(root, workspace.directory, 'prebuilds.json'))
          const member = (path: string): Buffer => {
            const result = spawnSync('tar', ['-xOzf', upstream, `${archivePrefix}/${path}`], { maxBuffer: 512 * 1024 * 1024 })
            if (result.error || result.status !== 0) throw new Error(`Native official payload missing ${base}/${path}`)
            return result.stdout
          }
          const prebuildBytes = member('prebuilds.json'), prebuilds = JSON.parse(prebuildBytes.toString()) as { platform: string
            binaries: { path: string; kind: string; napi?: number }[] }
          if (!isDeepStrictEqual(JSON.parse(sourcePrebuild.toString()),
            prebuilds)) throw new Error(`Native published ABI contract differs from reviewed source: ${base}`)
          const binaries = prebuilds.binaries.map((binary) => {
            if (binary.path.startsWith('/') || binary.path.split('/').includes('..')) throw new Error(`Unsafe native binary path: ${base}`)
            const content = member(binary.path), linux = prebuilds.platform.startsWith('linux-'), arm = prebuilds.platform.endsWith('arm64')
            const format = linux ? content.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
              content.readUInt16LE(18) === (arm ? 183 : 62)
              : content.subarray(0, 4).equals(Buffer.from([0xcf, 0xfa, 0xed, 0xfe])) &&
                content.readUInt32LE(4) === (arm ? 0x100000c : 0x1000007)
            if (!format || (binary.kind === 'node-api' && (!binary.napi ||
              binary.napi > Number(process.versions.napi)))) throw new Error(`Native binary format/ABI mismatch: ${base}/${binary.path}`)
            return { ...binary, bytes: content.length, sha256: bytesSha256(content), formatVerified: true, runtimeLoaded: null }
          })
          nativeAudit = { metadataGitHeadAvailable: gitHead !== undefined, prebuildsSha256: bytesSha256(prebuildBytes),
            sourceContractSha256: bytesSha256(sourcePrebuild), sourceContractCommit: sourceCommit, binaryMaterials: binaries }
        }
        let payload = bytes, patchHash: string | undefined, patchFileName: string | undefined
        const patch = patches[base]
        if (!patch && (locator.includes('patch_hash=') || lock.patchedDependencies?.[base] !== undefined)) {
          throw new Error(`Frozen patch has no matching workspace patch: ${base}`)
        }
        if (patch) {
          const patchFile = resolve(root, patch), patchBytes = readFileSync(patchFile)
          patchHash = bytesSha256(patchBytes)
          patchFileName = `sources/${patchHash}.patch`
          writeFileSync(join(destination, patchFileName), patchBytes)
          if (!locator.includes(`patch_hash=${lock.patchedDependencies?.[base] ?? 'missing'}`) ||
            patchHash !== lock.patchedDependencies?.[base]) throw new Error(`Frozen patch identity mismatch: ${base}`)
          capture('tar', ['-xzf', upstream, '-C', scratch])
          capture('patch', ['--batch', '--fuzz=0', '-p1', '-i', patchFile], { cwd: join(scratch, archivePrefix) })
          const patched = join(scratch, 'patched.tgz')
          capture('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '-czf', patched, '-C', scratch, archivePrefix])
          payload = readFileSync(patched)
          manifest = JSON.parse(capture('tar', ['-xOzf', patched, manifestMember])) as Manifest
        }
        return { node: store(locator, manifest, payload, { kind: 'registry', url, integrity, ...(gitHead ? { gitHead } : {}),
          ...(patchHash ? { patchHash } : {}), ...(patchFileName ? { patchFile: patchFileName } : {}),
          ...(metadataSha256 ? { metadataSha256 } : {}), ...(metadataFile ? { metadataFile } : {}),
          ...(nativeAudit ? { nativeAudit } : {}) }, archivePrefix), manifest, ...(snapshot ? { snapshot } : {}) }
      } finally { rmSync(scratch, { recursive: true, force: true }) }
    })()
    nodes.set(locator, promise)
    return promise
  }
  const reference = (parent: SourceNode, name: string): string | undefined => {
    if (internal.has(name)) return `workspace:${name}`
    const ref = parent.importer?.dependencies?.[name]?.version ?? parent.importer?.optionalDependencies?.[name]?.version
      ?? parent.importer?.devDependencies?.[name]?.version ?? parent.snapshot?.dependencies?.[name]
      ?? parent.snapshot?.optionalDependencies?.[name]
    if (ref?.startsWith('link:')) {
      const info = importers.get(name)
      if (!info) throw new Error(`Frozen link has no product workspace: ${name}`)
      return `${name}@${info.manifest.version}`
    }
    return ref === undefined ? undefined : snapshotLocator(name, ref)
  }
  const graphs: ProductGraph[] = []
  for (const target of options.targets ?? PRODUCT_TARGETS) {
    const graph: ProductGraph = { ...target, roots: {}, fallbacks: {}, packages: {}, excluded: [] }
    const visit = async (locator: string, required: boolean, consumer: string, alias: string): Promise<string | undefined> => {
      const packageIdentity = locator.startsWith('workspace:') ? undefined : identity(locator)
      const platform = locator.startsWith('workspace:') ? internal.get(locator.slice('workspace:'.length))?.manifest
        : packageIdentity && (lock.packages[packageIdentity.base] ?? importers.get(packageIdentity.name)?.manifest)
      if (platform && !supportsTarget(platform, target)) {
        if (required) throw new Error(`Required product dependency is unavailable on ${target.id}: ${consumer} -> ${alias}`)
        graph.excluded.push({ consumer, name: alias, reason: `os/cpu/libc excludes ${target.id}` }); return undefined
      }
      const value = await load(locator), { manifest, node } = value
      if (!supportsTarget(manifest, target)) {
        if (required) throw new Error(`Required product dependency is unavailable on ${target.id}: ${consumer} -> ${alias}`)
        graph.excluded.push({ consumer, name: alias, reason: `os/cpu/libc excludes ${target.id}` }); return undefined
      }
      if (graph.packages[node.id]) return node.id
      const edges = { dependencies: {} as Record<string, string> }; graph.packages[node.id] = edges
      const names = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {})])
      for (const name of names) {
        const optional = manifest.optionalDependencies?.[name] !== undefined || (manifest.dependencies?.[name] === undefined &&
          manifest.peerDependenciesMeta?.[name]?.optional === true)
        const ref = reference(value, name)
        if (!ref) {
          if (optional && manifest.optionalDependencies?.[name] === undefined) { graph.excluded.push({ consumer: node.locator, name,
            reason: 'optional peer absent in frozen snapshot' }); continue }
          throw new Error(`Frozen runtime dependency missing: ${node.locator} -> ${name}`)
        }
        const childId = await visit(ref, !optional, node.locator, name)
        if (childId) {
          const child = shipped.get(childId)
          const range = manifest.optionalDependencies?.[name] ?? manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name]
          if (child && range && !range.startsWith('npm:') && !satisfies(child.version, range, { includePrerelease: true })) {
            throw new Error(
              `Frozen dependency version disagrees with packed manifest: ${manifest.name} -> ${name} ${range}, got ${child.version}`)
          }
          edges.dependencies[name] = childId
        }
      }
      return node.id
    }
    for (const value of packed) {
      const id = await visit(`workspace:${value.name}`, false, 'product roots', value.name)
      if (id) graph.roots[value.name] = id
    }
    const byName = new Map<string, string[]>()
    for (const id of Object.keys(graph.packages)) {
      const node = shipped.get(id)
      if (!node) throw new Error(`Product graph node is absent: ${id}`)
      const name = node.name, ids = byName.get(name) ?? []
      ids.push(id); byName.set(name, ids)
    }
    for (const [name, ids] of byName) if (!graph.roots[name] && ids.length === 1 && ids[0]) graph.fallbacks[name] = ids[0]
    graphs.push(graph)
  }
  const installer = readFileSync(join(root, 'scripts/release/offline-install.mjs'))
  copyFileSync(join(root, 'scripts/release/offline-install.mjs'), join(destination, 'offline-install.mjs'))
  copyFileSync(join(root, 'scripts/release/startup-observer.mjs'), join(destination, 'startup-observer.mjs'))
  const result: ProductClosure = { schemaVersion: 1, sourceCommit, lockFile: 'sources/pnpm-lock.yaml',
    lockSha256: bytesSha256(lockBytes), installerSha256: bytesSha256(installer), observerSha256: bytesSha256(readFileSync(join(root,
      'scripts/release/startup-observer.mjs'))), nodes: [...shipped.values()].sort((a, b) => a.id.localeCompare(b.id)), targets: graphs }
  writeFileSync(join(destination, PRODUCT_CLOSURE_FILE), `${JSON.stringify(result, null, 2)}\n`)
  return result
}
