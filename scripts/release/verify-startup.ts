/**
 * The release startup gate: install a packed artifact into a throwaway consumer
 * outside the repository, boot it against an isolated `DSH_HOME`, and prove the
 * installed executable serves the product before the artifact may be released.
 *
 * `verify-packed-install` stops at `--version` and an experimental-package
 * audit. Both passed for the 2026-11-28 release, whose tarball set shipped no
 * Cordis package at all: the installed tree resolved
 * `@deepseek-ai/cordis-plugin-include@1.1.0` from the public registry, that copy
 * lacks `parseEntryYaml`/`stringifyEntryYaml`, `dsh-config-editor` and
 * `dsh-agent-preset-registry` failed to import, and the process died at
 * `startup failed: 1 required plugin did not activate`. A version string and
 * 385 matching checksums were green the whole way.
 *
 * So this gate drives the real startup path and asserts what a person would:
 * the artifact satisfies its own `@deepseek-ai/` closure, the executable boots,
 * the listener answers unauthenticated requests with 401, and no entry is left
 * inactive. On failure it prints the artifact's own diagnostics verbatim —
 * the inactive plugin ids and the original import error — because that text is
 * what names the missing package.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { releaseFamily, type InstalledEntry } from './families.ts'
import { attempt, capture, isEntry } from './process.ts'
import {
  assertNoOwnRegistryFallback,
  assertSelfContained,
  installClosureGaps,
  packedPackages,
  registryFetches,
  type PackedPackage,
  type RegistrySourced,
} from './self-contained.ts'

/** What the gate observed, for the release manifest. */
export interface StartupEvidence {
  /** Package count the isolated install placed under `node_modules`. */
  readonly installedPackages: number
  /** `--version` the installed executable reported. */
  readonly version: string
  /** HTTP status the listener returned for an unauthenticated `GET /`. */
  readonly rootStatus: number
  /** Composed profile entries, counted from the artifact's own `--dump-config`. */
  readonly profileEntries: number
  /** `@deepseek-ai/` names the install resolved from a registry, each a recorded exception. */
  readonly registrySourced: readonly RegistrySourced[]
  /** Seconds between spawn and the first answer on the listener. */
  readonly readySeconds: number
}

/** Where a gate run puts its consumer, and what it may leave behind. */
interface GateOptions {
  readonly packages: ReadonlyMap<string, PackedPackage>
  readonly timeoutMs: number
  readonly requestedPort: number | undefined
  readonly keep: boolean
  readonly dumpProfile: string
  /** Directory npm may cache downloads in across runs; `undefined` keeps it inside the consumer. */
  readonly npmCache: string | undefined
}

/**
 * Environment for the installed artifact: no host Node hooks, no host DeepSeek
 * Harness home, and no ambient npm user agent that would confuse npm.
 * @param consumerRoot - the throwaway consumer directory.
 * @returns The child environment.
 */
export function consumerEnvironment(consumerRoot: string): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  delete environment.npm_config_user_agent
  delete environment.NPM_CONFIG_USER_AGENT
  delete environment.NODE_OPTIONS
  delete environment.NODE_PATH
  environment.DSH_HOME = resolve(consumerRoot, '.dsh')
  environment.DSH_AGENTS_HOME = resolve(consumerRoot, '.agents')
  environment.DSH_TELEMETRY_DISABLED = '1'
  return environment
}

/**
 * Write the consumer manifest that installs the artifact from its own tarballs.
 *
 * Every shipped package is a `file:` dependency, the entry included: packed
 * manifests declare each other by exact version, so leaving one out would send
 * npm to the registry for it — the failure this gate exists to catch.
 * @param consumerRoot - the throwaway consumer directory.
 * @param packages - the shipped packages by name.
 */
function writeConsumerManifest(consumerRoot: string, packages: ReadonlyMap<string, PackedPackage>): void {
  const shipped = [...packages.values()]
  writeFileSync(join(consumerRoot, 'package.json'), `${JSON.stringify({
    name: 'dsh-release-startup-gate',
    version: '0.0.0',
    private: true,
    dependencies: Object.fromEntries(shipped.filter(packed => packed.compatible).map(packed => [packed.name, packed.url])),
    // Keep foreign-platform metadata local without turning those tarballs into required installations.
    optionalDependencies: Object.fromEntries(shipped.filter(packed => !packed.compatible).map(packed => [packed.name, packed.url])),
  }, null, 2)}\n`)
}

/**
 * Reserve a loopback port and release it for the artifact to bind.
 * @returns A port nothing is listening on at the moment of the call.
 */
async function freePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        rejectPort(new Error('release startup gate: could not reserve a loopback port'))
        return
      }
      const { port } = address
      server.close(() => resolvePort(port))
    })
  })
}

/** The living artifact process and everything it printed. */
interface RunningProduct {
  readonly child: ChildProcess
  readonly output: () => string
  readonly stop: () => void
}

/**
 * Start the installed executable's web profile on a loopback port.
 * @param bin - absolute path of the installed executable entry.
 * @param cwd - consumer directory, which owns the profile and the npm cache.
 * @param env - the consumer's isolated environment.
 * @param port - loopback port to bind.
 * @returns The running process and its captured output.
 */
function startProduct(bin: string, cwd: string, env: NodeJS.ProcessEnv, port: number): RunningProduct {
  const child = spawn(process.execPath, [bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const collect = (chunk: Buffer): void => {
    output += chunk.toString()
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  const stop = (): void => {
    const pid = child.pid
    if (pid === undefined) return
    try {
      // Negative pid signals the whole process group, so a wrapper's children stop too.
      process.kill(-pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // Already gone: the gate's own timeout is the only outcome that matters.
      }
    }, 10_000).unref()
  }
  return { child, output: () => output, stop }
}

/**
 * Poll the listener until it answers or the deadline passes.
 * @param url - the loopback URL to request.
 * @param deadline - epoch milliseconds after which to give up.
 * @returns The first HTTP status, or `undefined` on timeout.
 */
async function awaitListener(url: string, deadline: number): Promise<number | undefined> {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      return response.status
    } catch {
      // Not listening yet, or not accepting connections: retry until the deadline.
      await new Promise(waited => setTimeout(waited, 500))
    }
  }
  return undefined
}

/**
 * Count the composed profile entries the installed artifact reports.
 * @param bin - absolute path of the installed executable entry.
 * @param profile - the shipped profile name.
 * @param cwd - consumer directory.
 * @param env - the consumer's isolated environment.
 * @returns The number of `- id:` rows in the composed tree.
 */
function countProfileEntries(bin: string, profile: string, cwd: string, env: NodeJS.ProcessEnv): number {
  const dumped = capture(process.execPath, [bin, '--profile', profile, '--dump-config'], { cwd, env })
  return dumped.split(/\r?\n/u).filter(line => /^- id: /u.test(line)).length
}

/**
 * Extract the artifact's own failure diagnostics so the gate reports the cause
 * rather than only its own verdict.
 * @param log - everything the artifact printed.
 * @returns The `startup failed` and `Failed plugins` sections, or the log's tail.
 */
export function failureExcerpt(log: string): string {
  const lines = log.split(/\r?\n/u)
  const start = lines.findIndex(line => /startup failed|did not activate/u.test(line))
  if (start === -1) return lines.slice(-60).join('\n')
  return lines.slice(start).join('\n').trimEnd()
}

/**
 * Run the gate.
 * @param options - the artifact, its entry point, and the run's limits.
 * @returns What the gate observed.
 * @throws When the artifact is not self-contained, the install reaches the
 * registry for a name it builds, or the product does not serve.
 */
async function runGate(entry: InstalledEntry, options: GateOptions): Promise<StartupEvidence> {
  const consumerRoot = mkdtempSync(join(tmpdir(), 'dsh-startup-gate-'))
  const environment = consumerEnvironment(consumerRoot)
  let product: RunningProduct | undefined
  try {
    writeConsumerManifest(consumerRoot, options.packages)
    console.log(`release startup gate: installing ${String(options.packages.size)} tarball(s) into ${consumerRoot}`)
    const install = attempt('npm', [
      'install',
      '--cache', options.npmCache ?? join(consumerRoot, '.npm-cache'),
      '--no-audit',
      '--no-fund',
      '--package-lock=true',
      '--loglevel=http',
    ], { cwd: consumerRoot, env: environment })
    const installLog = `${install.stdout}\n${install.stderr}`
    writeFileSync(join(consumerRoot, 'install.log'), installLog)
    if (install.status !== 0) {
      throw new Error(`release startup gate: npm install exited with ${String(install.status)}:\n${installLog.slice(-4000)}`)
    }

    const registrySourced = assertNoOwnRegistryFallback(consumerRoot, options.packages)
    const fetched = registryFetches(installLog)
    console.log(
      'release startup gate: the install took every @deepseek-ai package from the artifact'
      + (registrySourced.length === 0
        ? ''
        : `, plus ${String(registrySourced.length)} recorded exception(s) from the registry: ${registrySourced.map(entry => `${entry.name}@${entry.version}`).join(', ')}`),
    )
    if (fetched.size > 0) {
      console.log(`release startup gate: the install fetched ${String(fetched.size)} @deepseek-ai archive(s) from a registry, all recorded exceptions:`)
      for (const [name, fetch] of fetched) console.log(`  ${name} <- ${fetch.url}`)
    }

    const installedEntry = join(consumerRoot, 'node_modules', ...entry.packageName.split('/'))
    const bin = join(installedEntry, entry.binPath)
    const expected = options.packages.get(entry.packageName)
    if (expected === undefined) throw new Error(`${entry.packageName} is not among the shipped packages`)

    const version = capture(process.execPath, [bin, '--version'], { cwd: consumerRoot, env: environment })
    if (version !== expected.version) {
      throw new Error(`installed ${entry.packageName} --version reported ${JSON.stringify(version)}, expected ${expected.version}`)
    }
    console.log(`release startup gate: installed ${entry.packageName} reports ${version}`)

    const profileEntries = countProfileEntries(bin, options.dumpProfile, consumerRoot, environment)
    console.log(`release startup gate: the installed artifact composes ${String(profileEntries)} profile entries`)

    const port = options.requestedPort ?? await freePort()
    const url = `http://127.0.0.1:${String(port)}/`
    const startedAt = Date.now()
    product = startProduct(bin, consumerRoot, environment, port)
    const status = await awaitListener(url, Date.now() + options.timeoutMs)
    if (status === undefined) {
      const log = product.output()
      throw new Error(
        `release startup gate: ${entry.packageName} did not answer on ${url} within ${String(options.timeoutMs)}ms.\n`
        + failureExcerpt(log),
      )
    }
    const readySeconds = Math.round((Date.now() - startedAt) / 100) / 10
    const log = product.output()
    if (/startup failed|did not activate/u.test(log)) {
      throw new Error(`release startup gate: ${entry.packageName} reported inactive plugins.\n${failureExcerpt(log)}`)
    }
    if (status !== 401) {
      throw new Error(
        `release startup gate: ${url} answered ${String(status)} without a credential, expected 401.\n${failureExcerpt(log)}`,
      )
    }
    console.log(`release startup gate: ${url} answered 401 without a credential after ${String(readySeconds)}s`)

    return {
      installedPackages: countInstalledPackages(join(consumerRoot, 'node_modules')),
      version,
      rootStatus: status,
      profileEntries,
      registrySourced,
      readySeconds,
    }
  } finally {
    product?.stop()
    if (!options.keep) rmSync(consumerRoot, { recursive: true, force: true })
    else console.log(`release startup gate: kept ${consumerRoot}`)
  }
}

/**
 * Count the packages the isolated install placed under `node_modules`, including
 * the scoped and pnpm-nested ones a consumer can reach.
 * @param nodeModules - absolute path of the consumer's `node_modules`.
 * @returns The number of package directories carrying a manifest.
 */
export function countInstalledPackages(nodeModules: string): number {
  const listing = capture(process.execPath, ['-e', `
    const { readdirSync, existsSync, statSync } = require('node:fs')
    const { join } = require('node:path')
    const found = new Set()
    const walk = (root, depth) => {
      if (depth > 4 || !existsSync(root)) return
      for (const entry of readdirSync(root)) {
        if (entry.startsWith('.')) continue
        const path = join(root, entry)
        const nested = entry.startsWith('@') ? readdirSync(path).map(child => join(path, child)) : [path]
        for (const candidate of nested) {
          if (existsSync(join(candidate, 'package.json'))) found.add(candidate)
          walk(join(candidate, 'node_modules'), depth + 1)
        }
      }
    }
    walk(${JSON.stringify(nodeModules)}, 0)
    process.stdout.write(String(found.size))
  `], {})
  return Number.parseInt(listing, 10)
}

/**
 * Verify that a packed directory's `publish-order.txt` names every tarball in it.
 *
 * An order file shorter than the directory is the quiet form of an incomplete
 * artifact: the set is right, the installer that follows the order is not.
 * @param directory - absolute packed directory.
 * @throws When the order omits a tarball, or names one the directory lacks.
 */
function assertPublishOrderCoverage(directory: string): void {
  const orderPath = join(directory, 'publish-order.txt')
  if (!existsSync(orderPath)) return
  const listed = readFileSync(orderPath, 'utf8').split('\n').filter(line => line.trim() !== '')
  const tarballs = new Set(readdirSync(directory).filter(name => name.endsWith('.tgz')))
  const missing = [...tarballs].filter(name => !listed.includes(name)).sort()
  const phantom = listed.filter(name => !tarballs.has(name))
  if (missing.length === 0 && phantom.length === 0) {
    console.log(`release startup gate: publish-order covers all ${String(tarballs.size)} tarball(s) in ${directory}`)
    return
  }
  throw new Error(
    `publish-order.txt in ${directory} lists ${String(listed.length)} of ${String(tarballs.size)} tarball(s):\n`
    + (missing.length === 0 ? '' : `  not listed: ${missing.join(', ')}\n`)
    + (phantom.length === 0 ? '' : `  not in the directory: ${phantom.join(', ')}\n`)
    + 'An installer following that order would leave packages out.',
  )
}

/** Run the gate for the family named by `--family`. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      family: { type: 'string', default: 'dsh' },
      from: { type: 'string', multiple: true },
      port: { type: 'string' },
      'timeout-ms': { type: 'string' },
      profile: { type: 'string' },
      'npm-cache': { type: 'string' },
      'gate-evidence': { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  if (values.from === undefined || values.from.length === 0) {
    throw new Error('usage: verify-startup.ts --family dsh --from <packed directory> [--from ...] [--port 3099] [--keep]')
  }
  const family = releaseFamily(values.family)
  const entry = family.installedEntry
  if (entry === undefined) {
    console.log(`release startup gate: family ${family.id} publishes no executable, nothing to boot`)
    return
  }
  const root = process.cwd()
  const directories = values.from.map(directory => resolve(root, directory))
  for (const directory of directories) assertPublishOrderCoverage(directory)
  const packages = packedPackages(directories)
  const delivered = assertSelfContained(packages, entry.packageName)
  const gaps = installClosureGaps(packages, entry.packageName)
  console.log(
    `release startup gate: ${String(packages.size)} tarball(s) satisfy the install closure;`
    + ` ${String(gaps.length)} @deepseek-ai package(s) stay registry-sourced by exception`
    + (delivered.length === 0 ? '' : ` (${delivered.map(gap => gap.name).join(', ')})`),
  )

  const evidence = await runGate(entry, {
    packages,
    timeoutMs: Number.parseInt(values['timeout-ms'] ?? '180000', 10),
    requestedPort: values.port === undefined ? undefined : Number.parseInt(values.port, 10),
    keep: values.keep,
    dumpProfile: values.profile ?? 'web',
    npmCache: values['npm-cache'] === undefined ? undefined : resolve(root, values['npm-cache']),
  })
  const evidencePath = resolve(values['gate-evidence'] ?? 'dist/startup-gate.json')
  mkdirSync(dirname(evidencePath), { recursive: true })
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(
    `release startup gate: passed — ${String(evidence.installedPackages)} installed package(s),`
    + ` ${String(evidence.profileEntries)} composed profile entries, GET / = ${String(evidence.rootStatus)}`,
  )
}

if (isEntry(import.meta.url)) await main()
