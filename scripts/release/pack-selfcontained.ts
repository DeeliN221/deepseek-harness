/**
 * Pack one release family into a SELF-CONTAINED artifact: its own tarballs plus
 * every `@deepseek-ai/` package its install closure needs that another release
 * sequence in this repository builds, and the manifest a consumer can verify.
 *
 * `release:pack` produces one family's members, which is what the publish step
 * uploads to the registry. An artifact people install from a GitHub Release is a
 * different object: it must also satisfy its own closure, because the registry is
 * not a valid source for a name this repository builds — a same-version registry
 * copy may be different content, which is exactly how the 2026-11-28 release
 * shipped green and failed to boot.
 *
 * The extra sources are declared in {@link SHIPPED_CLOSURE_SOURCES}: the vendored
 * Cordis framework (`vendor/*`, its own release sequence) and the native system
 * entry (`native/system/packages/entry`, its own release workflow). Nothing here
 * changes either sequence's version line or publication: this script only decides
 * which tarballs travel in the released artifact.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pnpmInvocation } from '../pnpm-invocation.ts'
import { packFamilyMembers } from './pack.ts'
import { releaseFamily } from './families.ts'
import { capture, isEntry, runConcurrent } from './process.ts'
import { PUBLISH_ORDER_FILE } from './tarball.ts'
import { createProductClosure, PRODUCT_CLOSURE_FILE, type ProductClosure } from './product-closure.ts'
import { verifyProduct } from './offline-install.mjs'
import {
  assertSelfContained,
  installClosureGaps,
  packedPackages,
  publishOrder,
  readPackedDirectory,
  type ReleaseManifest,
} from './self-contained.ts'

/** A directory this repository builds that is not a member of the released family. */
interface ShippedClosureSource {
  /** Repository-relative directory whose manifest this script packs directly. */
  readonly directory: string
  /** Package name the directory builds, matched against the closure gap. */
  readonly name: string
  /** Build command a fresh checkout must run before this directory can pack. */
  readonly build: string | undefined
  /** Why it travels in the artifact instead of the registry. */
  readonly rationale: string
}

/**
 * Directories whose tarballs a self-contained dsh artifact must carry beyond the
 * released family. `vendor/*` is covered by its release family; the native entry
 * is packed directly because `native/system` publishes through its own workflow.
 */
const SHIPPED_CLOSURE_SOURCES: readonly ShippedClosureSource[] = [
  {
    directory: 'native/system/packages/entry',
    name: '@deepseek-ai/node-addon-system',
    build: 'pnpm --dir native/system run build:ts',
    rationale: 'the Landlock/flock entry dsh-sandbox-local requires; its platform prebuilts stay optional',
  },
]

/**
 * Hash a file the way `sha256sum` does.
 * @param path - absolute file path.
 * @returns Lowercase hexadecimal digest.
 */
function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Pack one shipped closure source into the artifact directory.
 * @param root - repository root.
 * @param source - the directory and package name to pack.
 * @param scratch - absolute scratch directory the packer writes into.
 * @param destination - absolute artifact directory the tarball moves into.
 * @returns The packed filename now in the artifact.
 */
async function packClosureSource(
  root: string, source: ShippedClosureSource, scratch: string, destination: string,
): Promise<string> {
  const directory = resolve(root, source.directory)
  if (source.build !== undefined && !existsSync(join(directory, 'lib'))) {
    throw new Error(`${source.directory} has no built lib/; run \`${source.build}\` before packing (${source.rationale})`)
  }
  const invocation = pnpmInvocation(['--dir', directory, 'pack', '--pack-destination', scratch])
  await runConcurrent(invocation.command, invocation.args)
  const packed = readPackedDirectory(scratch).find(candidate => candidate.name === source.name)
  if (packed === undefined) throw new Error(`${source.directory} packed no ${source.name}`)
  copyFileSync(join(scratch, packed.fileName), join(destination, packed.fileName))
  rmSync(join(scratch, packed.fileName), { force: true })
  return packed.fileName
}

/**
 * Pack a closure gap from the release family that builds it.
 * @param root - repository root.
 * @param gapName - the unresolved package name.
 * @param scratch - absolute scratch directory the packer writes into.
 * @param destination - absolute artifact directory the tarball moves into.
 * @returns The packed filename now in the artifact, or `undefined` when no family builds it.
 */
async function packFromReleaseFamily(
  root: string, gapName: string, scratch: string, destination: string,
): Promise<string | undefined> {
  for (const familyId of ['vendor']) {
    const family = releaseFamily(familyId)
    const member = family.members(root).find(candidate => candidate.name === gapName)
    if (member === undefined) continue
    const invocation = pnpmInvocation(['--dir', member.directory, 'pack', '--pack-destination', scratch])
    await runConcurrent(invocation.command, invocation.args)
    const packed = readPackedDirectory(scratch).find(candidate => candidate.name === gapName)
    if (packed === undefined) throw new Error(`${member.directory} packed no ${gapName}`)
    copyFileSync(join(scratch, packed.fileName), join(destination, packed.fileName))
    rmSync(join(scratch, packed.fileName), { force: true })
    return packed.fileName
  }
  return undefined
}

/**
 * Fill one artifact directory's install closure from the sources this repository builds.
 * @param root - repository root.
 * @param destination - absolute artifact directory.
 * @param entryName - the package a consumer installs first.
 * @returns The tarballs added, in packing order.
 */
async function fillClosure(root: string, destination: string, entryName: string): Promise<string[]> {
  const scratch = join(destination, '.closure-scratch')
  mkdirSync(scratch, { recursive: true })
  const added: string[] = []
  try {
    for (;;) {
      const packages = packedPackages([destination])
      const gaps = [...new Map([...packages.keys()].flatMap(name => installClosureGaps(packages, name)).map(gap => [gap.name,
        gap])).values()]
      const shippable = gaps.filter(gap => gap.exception === undefined)
      if (shippable.length === 0) return added
      let progressed = false
      for (const gap of shippable) {
        const source = SHIPPED_CLOSURE_SOURCES.find(candidate => candidate.name === gap.name)
        const packed = source === undefined
          ? await packFromReleaseFamily(root, gap.name, scratch, destination)
          : await packClosureSource(root, source, scratch, destination)
        if (packed === undefined) continue
        added.push(packed)
        progressed = true
      }
      if (!progressed) {
        assertSelfContained(packedPackages([destination]), entryName)
        return added
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Write the artifact's `publish-order.txt`, covering every tarball it ships.
 *
 * The family's own order only describes that family. An artifact also carries the
 * packages another sequence built, so the file is composed over the packed
 * directory and the family order is merely the tie-break. The count assertion is
 * the point of the step: a list shorter than the artifact is an installer that
 * silently skips packages, which is how a "self-contained" set installs
 * incompletely.
 * @param root - repository root, for the family's own order.
 * @param family - the release family whose order is preferred.
 * @param destination - absolute artifact directory.
 * @returns The written order.
 * @throws When the composed order does not cover every tarball in the directory.
 */
function writePublishOrder(
  root: string, family: ReturnType<typeof releaseFamily>, destination: string,
): string[] {
  const packages = packedPackages([destination])
  const preferred = family.publishOrder(family.members(root)).order.map(member => member.name)
  const order = publishOrder(packages, preferred)
  const tarballs = readdirSync(destination).filter(name => name.endsWith('.tgz')).length
  if (order.length !== tarballs) {
    throw new Error(
      `publish-order would list ${String(order.length)} of ${String(tarballs)} tarballs in ${destination};`
      + ' an installer reading it would leave packages out',
    )
  }
  writeFileSync(join(destination, PUBLISH_ORDER_FILE), `${order.join('\n')}\n`)
  return order
}

/**
 * Write `SHA256SUMS` in the `sha256sum -c` format the release tooling reads.
 * @param destination - absolute artifact directory.
 * @returns The manifest entries, in filename order, and the manifest's own digest pair.
 */
function writeChecksums(destination: string): { entries: { fileName: string; bytes: number; sha256: string }[]; sumsSha256: string } {
  const files = readdirSync(destination, { recursive: true }).map(String).filter(name =>
    !['SHA256SUMS', 'release-manifest.json'].includes(name) && statSync(join(destination, name)).isFile()).sort()
  const entries = files.map(fileName => ({ fileName: fileName.replaceAll('\\', '/'), bytes: statSync(join(destination, fileName)).size,
    sha256: sha256(join(destination, fileName)) }))
  const sumsPath = join(destination, 'SHA256SUMS')
  writeFileSync(sumsPath, `${entries.map(entry => `${entry.sha256}  ${entry.fileName}`).join('\n')}\n`)
  chmodSync(sumsPath, 0o644)
  return { entries, sumsSha256: sha256(sumsPath) }
}

/**
 * Write `release-manifest.json` beside the artifact's tarballs.
 * @param destination - absolute artifact directory.
 * @param options - source commit, product identity, entry package, and gate evidence.
 * @returns The path written.
 */
function writeManifest(
  destination: string,
  options: { version: string; sourceCommit: string; entryName: string; gateEvidence: string | undefined; product: string },
): string {
  const planPath = join(destination, PRODUCT_CLOSURE_FILE)
  if (!existsSync(planPath)) throw new Error('Product closure is missing; old scope-only artifacts cannot be finalized')
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as ProductClosure
  if (plan.sourceCommit !== options.sourceCommit) throw new Error('Product closure source commit changed')
  const graphSha256 = sha256(planPath)
  for (const target of plan.targets) verifyProduct(destination, plan, target.id)
  const evidence = options.gateEvidence === undefined ? undefined : JSON.parse(readFileSync(options.gateEvidence, 'utf8')) as {
    productGraphSha256?: string
    sourceCommit?: string
    target?: string
    rootStatus?: number
    requiredPolicyPassed?: boolean
    networkIsolation?: { method?: string; parent?: string; current?: string }
    activation?: { appReady?: boolean; requiredPolicyPassed?: boolean; externalModules?: unknown[] }
  }
  if (evidence && (evidence.productGraphSha256 !== graphSha256 || evidence.sourceCommit !== options.sourceCommit ||
    evidence.rootStatus !== 401 || evidence.requiredPolicyPassed !== true
    || evidence.networkIsolation?.method !== 'bwrap-unshare-net' || !evidence.networkIsolation.parent ||
      !evidence.networkIsolation.current || evidence.networkIsolation.parent === evidence.networkIsolation.current
    || evidence.activation?.appReady !== true || evidence.activation.requiredPolicyPassed !== true ||
      !Array.isArray(evidence.activation.externalModules) || evidence.activation.externalModules.length !== 0
    ||
      !plan.targets.some(target => target.id === evidence.target))) {
    throw new Error('Startup evidence does not prove this exact isolated product graph')
  }
  if (options.gateEvidence) copyFileSync(options.gateEvidence, join(destination, 'startup-gate.json'))
  const checksums = writeChecksums(destination)
  const manifest: ReleaseManifest = {
    schemaVersion: 2, product: options.product, version: options.version, sourceCommit: options.sourceCommit,
    buildTime: new Date().toISOString(), packageCount: plan.nodes.length,
    totalBytes: checksums.entries.reduce((total, entry) => total + entry.bytes, 0),
    sha256SumsFile: 'SHA256SUMS', sha256SumsSha256: checksums.sumsSha256,
    selfContained: evidence !== undefined, registryExceptions: [],
    closure: { fileName: PRODUCT_CLOSURE_FILE, sha256: graphSha256, installer: 'offline-install.mjs',
      installerSha256: plan.installerSha256, lockSha256: plan.lockSha256,
      targets: plan.targets.map(target => ({ id: target.id, packages: Object.keys(target.packages).length, materialVerified: true,
        startup: evidence?.target === target.id ? evidence : null })) },
    verification: { buildGate: 'pnpm run build:official', acceptance: evidence ?? null, payloadFiles: checksums.entries.length },
    packages: plan.nodes.map(node => ({ id: node.id, locator: node.locator, name: node.name, version: node.version,
      fileName: node.artifact, bytes: node.bytes, sha256: node.sha256, source: 'artifact' })),
  }
  const path = join(destination, 'release-manifest.json')
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
  return path
}

/**
 * Resolve the commit a release artifact was packed from.
 * @param root - repository root.
 * @returns The repository's current `HEAD`, spelled as `git` reports it.
 */
function headCommit(root: string): string {
  return capture('git', ['rev-parse', 'HEAD'], { cwd: root })
}

/** Pack the self-contained artifact named by `--out`. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      family: { type: 'string', default: 'dsh' },
      out: { type: 'string' },
      concurrency: { type: 'string' },
      'source-commit': { type: 'string' },
      'source-cache': { type: 'string' },
      'gate-evidence': { type: 'string' },
      'manifest-only': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  const family = releaseFamily(values.family)
  const entry = family.installedEntry
  if (entry === undefined) throw new Error(`family ${family.id} publishes no executable to ship self-contained`)
  const root = process.cwd()
  const destination = resolve(root, values.out ?? 'dist/dsh-release')
  const sourceCommit = values['source-commit'] ?? headCommit(root)
  const gateEvidence = values['gate-evidence'] === undefined ? undefined : resolve(root, values['gate-evidence'])

  if (!values['manifest-only']) {
    const concurrency = Number.parseInt(values.concurrency ?? '8', 10)
    family.verifyBuildArtifacts(root)
    const members = await packFamilyMembers(root, family, destination, concurrency)
    const added = await fillClosure(root, destination, entry.packageName)
    await createProductClosure({ root, destination, sourceCommit, sourceCache: resolve(root,
      values['source-cache'] ?? 'dist/release-source-cache') })
    console.log(
      `release pack self-contained: ${String(members.length)} ${family.id} tarball(s) + ${String(added.length)} closure tarball(s) in ${destination}`)
  }
  // Written in both modes: a manifest-only run over an existing artifact still
  // owns the order file, because the defect this step fixes ships in that file.
  const order = writePublishOrder(root, family, destination)
  console.log(`release pack self-contained: publish-order lists ${String(order.length)} tarball(s)`)

  const members = family.members(root)
  const version = members[0]?.version ?? '0.0.0'
  const manifestPath = writeManifest(destination, {
    product: family.id,
    version,
    sourceCommit,
    entryName: entry.packageName,
    gateEvidence,
  })
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ReleaseManifest
  console.log(
    `release pack self-contained: ${String(manifest.packageCount)} tarball(s), ${String(manifest.totalBytes)} B,`
    + ` self-contained, manifest ${manifestPath}`,
  )
  for (const exception of manifest.registryExceptions) {
    console.log(`  registry exception: ${exception.name}@${exception.version} — ${exception.reason}`)
  }
}

if (isEntry(import.meta.url)) await main()
