#!/usr/bin/env node
/**
 * Update every DSH instance on this machine from source. No configuration file and no
 * environment variables: the host layout, repositories, an engine-compatible node, the
 * enabled bundle set and whether a proxy answers are all detected.
 *
 *   fetch each repository → fast-forward only when it is safe → build the advanced ones
 *   → relink the instance profiles → compose-check → restart once.
 *
 * A run with nothing to update costs a few shallow fetches.
 *
 * Usage: node scripts/machine/update.mjs [--dry-run] [--force] [--no-restart] [--relink-only] [--ref <ref>]
 *
 * Safety: the base checkout is usually also the development tree, so a repository is
 * only fast-forwarded when it has no uncommitted paths and no commits the target does
 * not contain. `--force` is the explicit opt-in that overwrites instead.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { connect } from 'node:net'

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const value = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const DRY = flag('--dry-run')
const RESTART = !flag('--no-restart')
const RELINK_ONLY = flag('--relink-only')
const FORCE = flag('--force')
const REF = value('--ref')
const log = message => console.log(message)

const here = dirname(new URL(import.meta.url).pathname)
const checkout = resolve(here, '../..')
const home = homedir()

// ── engine-compatible node ────────────────────────────────────────────────────────────
const ENGINE = (() => {
  const declared = (() => {
    try { return JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).engines?.node ?? '' } catch { return '' }
  })()
  const match = declared.match(/(\d+)\.(\d+)/)
  return { major: Number(match?.[1] ?? 24), minor: Number(match?.[2] ?? 0) }
})()

function nodeSatisfies(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' })
  if (result.status !== 0) return false
  const [major, minor] = result.stdout.trim().replace(/^v/, '').split('.').map(Number)
  if (major === ENGINE.major) return minor >= ENGINE.minor
  return major >= 26 && (major > 26 || minor >= 13)
}

function pickNode() {
  const candidates = [process.execPath, '/opt/node24/bin/node', '/opt/homebrew/opt/node@24/bin/node', join(home, '.local/bin/node')]
  const runtimes = join(home, '.local/share/dsh')
  if (existsSync(runtimes)) {
    for (const entry of readdirSync(runtimes)) {
      const candidate = join(runtimes, entry, 'node-runtime/node_modules/node/bin/node')
      if (existsSync(candidate)) candidates.push(candidate)
    }
  }
  return candidates.find(nodeSatisfies) ?? process.execPath
}
const NODE = pickNode()

// ── proxy: only when a local relay answers ───────────────────────────────────────────
const PROXY = await new Promise(done => {
  const socket = connect({ host: '127.0.0.1', port: 7897, timeout: 400 })
  socket.once('connect', () => { socket.destroy(); done(true) })
  socket.once('timeout', () => { socket.destroy(); done(false) })
  socket.once('error', () => { socket.destroy(); done(false) })
})
const childEnv = {
  ...process.env,
  PATH: `${dirname(NODE)}:${process.env.PATH ?? ''}`,
  ...(PROXY ? { https_proxy: 'http://127.0.0.1:7897', http_proxy: 'http://127.0.0.1:7897', NODE_USE_ENV_PROXY: '1', no_proxy: '127.0.0.1,localhost' } : {}),
}

// ── host layout ──────────────────────────────────────────────────────────────────────
const SHARED_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deelin221/dsh-session-memory',
  'dsh-magpie-connector',
  '@deelin221/dsh-copilot-acp',
  '@deelin221/dsh-plantuml',
  '@deelin221/dsh-session-fts',
  '@deelin221/dsh-obsidian-ignis',
  'dsh-context',
  'dsh-task-center',
  'dsh-bot-team',
  '@vectorize-io/hindsight-coding-agents',
  '@deepseek-ai/dsh-client-ui-connectors',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  'dsh-pele-mermaid',
]
const CHAT_BUNDLES = ['@xmanrui/dsh-im', '@deepseek-ai/dsh-feishu', '@deepseek-ai/dsh-wecom', '@deepseek-ai/dsh-tencent-meeting']
const bundlesFor = dual => (dual ? [...SHARED_BUNDLES, ...CHAT_BUNDLES] : [...SHARED_BUNDLES])

function detectInstances() {
  const dual = ['zzl', 'dmh']
    .map(name => ({ name, home: join(home, 'dsh', name, 'harness'), service: `dsh-${name}`, port: name === 'zzl' ? 3085 : 3096 }))
    .filter(instance => existsSync(join(instance.home, 'profiles/web/package.json')))
  if (dual.length === 2) return dual.map(instance => ({ ...instance, prune: true, bundles: bundlesFor(true) }))
  if (existsSync(join(home, '.dsh/profiles/web/package.json'))) {
    const label = 'site.xbugs.dsh'
    const plist = join(home, 'Library/LaunchAgents', `${label}.plist`)
    const launcher = join(home, '.local/bin/dsh-main.py')
    const mac = existsSync(plist) || existsSync(launcher)
    return [{
      home: join(home, '.dsh'),
      service: mac ? label : 'dsh',
      port: 3080,
      prune: true,
      bundles: bundlesFor(false),
      ...(mac ? { launchd: `gui/${process.getuid?.() ?? 501}/${label}`, launcher } : {}),
    }]
  }
  throw new Error(`no DSH instance found under ${home}`)
}

// ── repositories ────────────────────────────────────────────────────────────────────
const PLUGIN_ALIASES = {
  'dsh-plantuml': { '@deelin221/dsh-plantuml': '.' },
  'dsh-session-fts': { '@deelin221/dsh-session-fts': '.' },
  'dsh-obsidian-ignis': { '@deelin221/dsh-obsidian-ignis': '.' },
  'dsh-session-memory': { '@deelin221/dsh-session-memory': 'dsh-plugin' },
  'dsh-im': { '@xmanrui/dsh-im': '.' },
}

const PLUGIN_BUILDS = {
  'dsh-acp': { entry: 'dist/mainchat-host.js', npm: true },
  'dsh-obsidian-ignis': { entry: 'dist/client.js' },
  'dsh-task-center': { entry: 'lib/index.mjs', hostPeers: ['cordis', 'dsh-error', 'dsh-scope'] },
}

function detectRepos() {
  const repos = [{ base: true, path: checkout, branch: 'master', install: true, build: 'build:official --serial' }]
  const pluginRoot = join(dirname(checkout), 'plugins')
  if (!existsSync(pluginRoot)) return repos
  for (const name of readdirSync(pluginRoot)) {
    const path = join(pluginRoot, name)
    if (!existsSync(join(path, '.git'))) continue
    const branch = spawnSync('git', ['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout?.trim() || 'main'
    const aliases = Object.entries(PLUGIN_ALIASES[name] ?? {}).map(([aliasName, dir]) => ({ name: aliasName, dir }))
    repos.push({ path, branch, install: name !== 'dsh-session-memory', sourceBuild: PLUGIN_BUILDS[name], ...(aliases.length > 0 ? { aliases } : {}) })
  }
  return repos
}

const repos = detectRepos()
const instances = detectInstances()
const base = repos.find(repo => repo.base)
log(`host ${hostname()} · node ${NODE} · ${repos.length} repos · ${instances.length} instance(s)${PROXY ? ' · proxy' : ''}`)

const run = (command, commandArgs, options = {}) => {
  if (DRY) { log(`  would: ${command} ${commandArgs.join(' ')}`); return { status: 0 } }
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', stdio: 'inherit', env: childEnv, ...options })
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed`)
  return result
}
const capture = (command, commandArgs, options = {}) => {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', env: childEnv, ...options })
  return result.status === 0 ? result.stdout.trim() : undefined
}
const git = (repo, ...gitArgs) => capture('git', ['-C', repo.path, ...gitArgs])

// ── fetch, then advance only when nothing local would be lost ─────────────────────────
log('[1/5] fetch')
const advanced = []
for (const repo of repos) {
  if (!existsSync(join(repo.path, '.git'))) { log(`  skip (not a checkout): ${repo.path}`); continue }
  const branch = repo.base && REF !== undefined ? REF : repo.branch
  if (!DRY) {
    const fetched = spawnSync('git', ['-C', repo.path, 'fetch', '--no-tags', 'origin', branch], { encoding: 'utf8', env: childEnv })
    if (fetched.status !== 0) { log(`  fetch failed: ${repo.path.split('/').at(-1)}`); continue }
  }
  const head = git(repo, 'rev-parse', 'HEAD')
  let target = DRY ? head : git(repo, 'rev-parse', 'FETCH_HEAD')
  if (target === undefined) continue
  if (!DRY && head !== target && git(repo, 'rev-parse', '--is-shallow-repository') === 'true') {
    run('git', ['-C', repo.path, 'fetch', '--unshallow', 'origin', branch])
    target = git(repo, 'rev-parse', 'FETCH_HEAD')
    if (target === undefined) throw new Error(`could not resolve fetched commit in ${repo.path}`)
  }
  const pending = join(repo.path, '.git', 'dsh-source-build-pending')
  if (head === target) {
    if (repo.sourceBuild && (existsSync(pending) || !existsSync(join(repo.path, repo.sourceBuild.entry)))) advanced.push(repo)
    continue
  }
  const name = repo.path.split('/').at(-1)
  const dirty = (git(repo, 'status', '--porcelain') ?? '') !== ''
  const localCommits = Number(git(repo, 'rev-list', '--count', `${target}..HEAD`) ?? '0')
  if (!FORCE && (dirty || localCommits > 0)) {
    log(`  keep ${name}: ${dirty ? 'uncommitted changes' : `${localCommits} local commit(s)`} — use --force to overwrite`)
    continue
  }
  log(`  > ${name} ${head.slice(0, 10)} → ${target.slice(0, 10)}`)
  if (!DRY) {
    const merged = spawnSync('git', ['-C', repo.path, 'merge', '--ff-only', target], { encoding: 'utf8', env: childEnv })
    if (merged.status !== 0) { log(`  keep ${name}: not a fast-forward`); continue }
  }
  advanced.push(repo)
}
if (typeof base.build === 'string' && !existsSync(join(base.path, 'apps/cli/lib/bin.js')) && !advanced.includes(base)) {
  log('  ! base has no build output yet')
  advanced.push(base)
}
if (advanced.length === 0 && !RELINK_ONLY) { log('nothing moved — no rebuild, no restart'); process.exit(0) }

log(`[2/5] build ${advanced.length} repo(s)`)
for (const repo of advanced) {
  if (repo.sourceBuild) {
    const { entry, npm, hostPeers = [] } = repo.sourceBuild
    const pending = join(repo.path, '.git', 'dsh-source-build-pending')
    const peerLinks = hostPeers.flatMap(name => {
      const path = join(repo.path, 'node_modules/@deepseek-ai', name)
      if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return []
      return [[path, readlinkSync(path)]]
    })
    if (!DRY) writeFileSync(pending, '')
    if (npm) {
      run('npm', ['install', '--no-package-lock', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: repo.path })
    } else {
      try {
        run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: repo.path })
      } finally {
        if (!DRY) for (const [path, target] of peerLinks) {
          if (!existsSync(path)) {
            mkdirSync(dirname(path), { recursive: true })
            symlinkSync(target, path, 'dir')
          }
        }
      }
    }
    run('npm', ['run', 'build'], { cwd: repo.path })
    if (!DRY) {
      if (!existsSync(join(repo.path, entry))) throw new Error(`missing ${entry} after building ${repo.path}`)
      rmSync(pending)
    }
    continue
  }
  if (repo.install === true) {
    const frozen = spawnSync('pnpm', ['install', '--frozen-lockfile'], { cwd: repo.path, stdio: 'inherit', env: childEnv })
    if (frozen.status !== 0) run('pnpm', ['install', '--no-frozen-lockfile'], { cwd: repo.path, stdio: 'inherit' })
  }
  if (typeof repo.build === 'string') {
    const result = spawnSync('pnpm', ['run', ...repo.build.split(' ')], { cwd: repo.path, stdio: 'inherit', env: { ...childEnv, DSH_BUILD_CLIENT_PROFILE: 'official' } })
    if (result.status !== 0 && repo.base) throw new Error(`build failed in ${repo.path}`)
    if (result.status !== 0) log(`  WARN build failed in ${repo.path}; linking its current output`)
  }
}

// ── relink ─────────────────────────────────────────────────────────────────────────
function packageIndex() {
  const byName = new Map()
  const record = directory => {
    const manifestPath = join(directory, 'package.json')
    if (!existsSync(manifestPath)) return
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name === 'string' && !byName.has(manifest.name)) byName.set(manifest.name, directory)
    } catch {}
  }
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const file = join(directory, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.name === 'package.json') record(dirname(file))
    }
  }
  for (const repo of repos) {
    if (repo.base) { walk(join(repo.path, 'packages')); walk(join(repo.path, 'apps')) }
    else { record(repo.path); for (const alias of repo.aliases ?? []) byName.set(alias.name, join(repo.path, alias.dir)) }
  }
  return byName
}
const byName = packageIndex()

log('[3/5] relink')
for (const instance of instances) {
  const profile = join(instance.home, 'profiles/web')
  const manifestPath = join(profile, 'package.json')
  const modules = join(profile, 'node_modules')
  const data = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const relink = (name, target) => {
    if (DRY) return
    const destination = join(modules, name)
    mkdirSync(dirname(destination), { recursive: true })
    try { rmSync(destination, { recursive: true, force: true }) } catch {}
    symlinkSync(resolve(target), destination, 'dir')
  }
  const keep = new Set([...instance.bundles, '@deepseek-ai/dsh', '@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/schemastery'])
  const current = data.dsh?.profile?.bundles ?? []
  const same = current.length === instance.bundles.length && instance.bundles.every(name => current.includes(name))
  if (!same) data.dsh = { ...(data.dsh ?? {}), profile: { ...(data.dsh?.profile ?? {}), bundles: [...instance.bundles] } }
  let linked = 0
  let pruned = 0
  for (const [name, spec] of Object.entries(data.dependencies)) {
    if (name.startsWith('@deepseek-ai/')) {
      if (instance.prune === true && !keep.has(name)) { delete data.dependencies[name]; pruned += 1; continue }
      const source = byName.get(name)
      if (source === undefined) continue
      data.dependencies[name] = `link:${source}`
      relink(name, source)
      linked += 1
      continue
    }
    const source = byName.get(name)
    if (source !== undefined) { data.dependencies[name] = `link:${source}`; relink(name, source); linked += 1; continue }
    if (/^(link|file):/.test(spec)) {
      const target = spec.replace(/^(link|file):/, '')
      if (existsSync(target)) relink(name, target)
    }
  }
  if (!DRY) writeFileSync(manifestPath, JSON.stringify(data, null, 2) + '\n')
  const notes = [same ? '' : `bundles → ${instance.bundles.length}`, pruned ? `pruned ${pruned}` : '', `linked ${linked}`].filter(Boolean)
  log(`  ${instance.name ?? instance.service}: ${notes.join(', ')}`)
}

// ── verify ────────────────────────────────────────────────────────────────────────
log('[4/5] compose check')
const cli = join(base.path, 'apps/cli/lib/bin.js')
for (const instance of instances) {
  const result = spawnSync(NODE, [cli, '--profile', 'web', '--dump-config'], { encoding: 'utf8', env: { ...childEnv, DSH_HOME: instance.home } })
  const entries = (result.stdout ?? '').split('\n').filter(line => line.startsWith('- id:')).length
  if (result.status !== 0) {
    console.error(`  FAIL ${instance.home} cannot compose; left on the previous build`)
    console.error((result.stderr ?? '').split('\n').slice(0, 5).join('\n'))
    process.exit(1)
  }
  log(`  ${instance.home}: ${entries} entries`)
}

if (!RESTART) { log('[5/5] restart skipped'); process.exit(0) }
log('[5/5] restart')
for (const instance of instances) {
  if (instance.launchd !== undefined) {
    if (instance.launcher !== undefined && existsSync(instance.launcher) && !DRY) {
      const text = readFileSync(instance.launcher, 'utf8')
      const next = text
        .replace(/^RUNTIME = Path\(.*\)$/m, `RUNTIME = Path("${base.path}")`)
        .replace(/^DSH = .*$/m, 'DSH = RUNTIME / "apps/cli/lib/bin.js"')
      if (next !== text) writeFileSync(instance.launcher, next)
    }
    run('launchctl', ['kickstart', '-k', instance.launchd])
  } else {
    run('systemctl', ['--user', 'restart', instance.service])
  }
  if (!DRY) execFileSync('sleep', ['12'])
  const code = DRY ? 'dry' : (capture('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${instance.port}/`]) ?? '?')
  log(`  ${instance.service}: http=${code}`)
}
