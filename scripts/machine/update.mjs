#!/usr/bin/env node
/**
 * One update loop for every DSH instance on this device.
 *
 * The base and its fork plugins iterate fast, so an update has to cost the pull plus a
 * build of whatever moved — not a release-artifact transfer and not a rebind of
 * thousands of store links. This script keeps that shape:
 *
 *   fetch every configured repository → build only the ones whose HEAD moved →
 *   relink each instance profile (by package name) → verify → restart once.
 *
 * Nothing is rebuilt when nothing moved, so a no-op run costs a few shallow fetches.
 *
 * Usage:
 *   node update.mjs [--ref <base-ref>] [--dry-run] [--no-restart] [--relink-only] [--force]
 *
 * Configuration: `$DSH_UPDATE_CONFIG` or `~/.dsh/update.json`
 *   {
 *     "node": "/opt/node24/bin/node",
 *     "repos": [
 *       { "base": true, "path": "~/dsh/.../deepseek-harness", "branch": "master",
 *         "build": "build:official --serial", "install": true },
 *       { "path": "~/dsh/.../plugins/dsh-im", "branch": "main", "build": "build" }
 *     ],
 *     "instances": [
 *       { "home": "~/dsh/zzl/harness", "service": "dsh-zzl", "port": 3085 },
 *       { "home": "~/.dsh", "service": "site.xbugs.dsh", "port": 3080,
 *         "launchd": "gui/501/site.xbugs.dsh",
 *         "plist": "~/Library/LaunchAgents/site.xbugs.dsh.plist",
 *         "launcher": "~/.local/bin/dsh-main.py" }
 *     ]
 *   }
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

const expand = path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
const configPath = expand(process.env.DSH_UPDATE_CONFIG ?? '~/.dsh/update.json')
if (!existsSync(configPath)) {
  console.error(`missing config: ${configPath}`)
  process.exit(1)
}
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const node = process.env.DSH_UPDATE_NODE ?? (config.node ? expand(config.node) : process.execPath)
const repos = (config.repos ?? []).map(repo => ({ ...repo, path: expand(repo.path), branch: repo.branch ?? 'main' }))
const instances = (config.instances ?? []).map(instance => ({
  ...instance,
  home: expand(instance.home),
  service: instance.service ?? 'dsh',
  port: instance.port ?? 3080,
}))
const base = repos.find(repo => repo.base)
if (base === undefined) {
  console.error('config must mark one repository as "base"')
  process.exit(1)
}

/** Run a command, or only report it under --dry-run. */
function run(command, commandArgs, options = {}) {
  if (DRY) {
    console.log(`  would: ${command} ${commandArgs.join(' ')}`)
    return { stdout: '', status: 0 }
  }
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', stdio: options.quiet ? 'pipe' : 'inherit', ...options })
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} failed: ${result.status}`)
  return result
}

function capture(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', ...options })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function git(repo, ...gitArgs) {
  return capture('git', ['-C', repo.path, ...gitArgs])
}

console.log(`[1/5] fetch ${repos.length} repositories`)
const moved = []
for (const repo of repos) {
  // A device bootstraps itself: a configured repository that is not checked out yet is
  // cloned at its branch, so one config plus one command brings a machine to source mode.
  if (!existsSync(join(repo.path, '.git'))) {
    if (typeof repo.url !== 'string') {
      console.error(`  skip (not a git checkout and no url): ${repo.path}`)
      continue
    }
    console.log(`  + clone ${repo.url} -> ${repo.path}`)
    mkdirSync(dirname(repo.path), { recursive: true })
    if (!DRY) {
      const cloned = spawnSync('git', ['clone', '--depth', '1', '--branch', repo.branch, repo.url, repo.path], { encoding: 'utf8', stdio: 'inherit' })
      if (cloned.status !== 0) { console.error(`  clone failed: ${repo.url}`); continue }
    }
    moved.push(repo)
    continue
  }
  const target = `${repo.base && REF !== undefined ? REF : repo.branch}`
  if (!DRY) {
    const fetched = spawnSync('git', ['-C', repo.path, 'fetch', '--depth', '1', 'origin', target], { encoding: 'utf8' })
    if (fetched.status !== 0) {
      console.error(`  fetch failed for ${repo.path}: ${fetched.stderr.trim().split('\n').at(-1)}`)
      continue
    }
  }
  const before = git(repo, 'rev-parse', 'HEAD')
  const after = DRY ? before : git(repo, 'rev-parse', 'FETCH_HEAD')
  if (after === undefined) continue
  if (before === after && !FORCE) {
    console.log(`  = ${repo.path.split('/').at(-1)} already at ${String(before).slice(0, 10)}`)
    continue
  }
  if (before === after) {
    console.log(`  = ${repo.path.split('/').at(-1)} unchanged, rebuilding because --force`)
    moved.push(repo)
    continue
  }
  console.log(`  > ${repo.path.split('/').at(-1)} ${String(before).slice(0, 10)} -> ${after.slice(0, 10)}`)
  if (!DRY) git(repo, 'reset', '--hard', after)
  moved.push(repo)
}

// A checkout can be fresh (cloned moments ago) while its HEAD already matches the
// remote, so "HEAD moved" misses the one case that matters most: no build output yet.
if (typeof base.build === 'string' && !existsSync(join(base.path, 'apps/cli/lib/bin.js'))) {
  if (!moved.includes(base)) {
    console.log(`  ! ${base.path.split('/').at(-1)} has no build output yet — building it`)
    moved.push(base)
  }
}

if (moved.length === 0 && !RELINK_ONLY) {
  console.log('[2/5] nothing moved — no rebuild, no restart')
  process.exit(0)
}

console.log(`[2/5] build ${moved.length} changed repository(ies)`)
for (const repo of moved) {
  const name = repo.path.split('/').at(-1)
  console.log(`  ${name}`)
  // A plugin repository may ship its built output (`lib/`, `dist/`) or be plain JS, so a
  // build only runs when the config names one. Installation tolerates a repository that
  // carries no pnpm lockfile (some fork plugins use bun): a frozen install is attempted
  // first, then a plain one.
  if (repo.install === true) {
    const frozen = spawnSync('pnpm', ['install', '--frozen-lockfile'], { cwd: repo.path, stdio: 'inherit' })
    if (frozen.status !== 0) {
      console.log('  (no usable lockfile: installing without --frozen-lockfile)')
      const unfrozen = spawnSync('pnpm', ['install', '--no-frozen-lockfile'], { cwd: repo.path, stdio: 'inherit' })
      if (unfrozen.status !== 0 && repo.base) throw new Error(`install failed in ${repo.path}`)
    }
  }
  if (typeof repo.build === 'string') {
    const result = spawnSync('pnpm', ['run', ...repo.build.split(' ')], {
      cwd: repo.path, stdio: 'inherit', env: { ...process.env, DSH_BUILD_CLIENT_PROFILE: 'official' },
    })
    if (result.status !== 0) {
      // The base must build; a plugin that fails to build keeps its previous output.
      if (repo.base) throw new Error(`build failed in ${repo.path}`)
      console.error(`  WARN build failed in ${repo.path}; linking its existing output`)
    }
  }
}

console.log('[3/5] relink instance profiles')
/** Every package name this device can serve from source: the base workspace, then plugin checkouts. */
function packageIndex() {
  const byName = new Map()
  const record = directory => {
    const manifest = join(directory, 'package.json')
    if (!existsSync(manifest)) return
    try {
      const data = JSON.parse(readFileSync(manifest, 'utf8'))
      if (typeof data.name === 'string' && !byName.has(data.name)) byName.set(data.name, directory)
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
    // A plugin repository publishes under a name the checkout may not carry at its
    // root (a monorepo member, or a renamed package), so `aliases` maps the profile's
    // dependency name onto the directory that really holds it.
    record(repo.path)
    for (const alias of repo.aliases ?? []) byName.set(alias.name, join(repo.path, alias.dir ?? '.'))
  }
  return byName
}

function relinkInstance(instance, byName) {
  const profile = join(instance.home, 'profiles/web')
  const manifestPath = join(profile, 'package.json')
  const modules = join(profile, 'node_modules')
  const data = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const relink = (name, target) => {
    const destination = join(modules, name)
    if (DRY) return
    mkdirSync(dirname(destination), { recursive: true })
    // A previous install may have materialised the package as a real directory (a store
    // copy), so removal has to be recursive before the symlink can replace it.
    try { rmSync(destination, { recursive: true, force: true }) } catch {}
    symlinkSync(resolve(target), destination, 'dir')
  }
  let official = 0
  let plugins = 0
  const unresolved = []
  for (const [name, spec] of Object.entries(data.dependencies)) {
    const source = byName.get(name)
    if (name.startsWith('@deepseek-ai/')) {
      if (source === undefined) { unresolved.push(name); continue }
      data.dependencies[name] = `link:${source}`
      relink(name, source)
      official += 1
      continue
    }
    if (source !== undefined) {
      data.dependencies[name] = `link:${source}`
      relink(name, source)
      plugins += 1
      continue
    }
    if (/^(link|file):/.test(spec)) {
      const target = spec.replace(/^(link|file):/, '')
      if (existsSync(target)) relink(name, target)
      else unresolved.push(`${name} (missing ${target})`)
    } else {
      unresolved.push(`${name}@${spec} (registry)`)
    }
  }
  // The enabled bundle set is part of the standard too: a device that should run the same
  // plugin surface as the others gets its list from the config instead of drifting.
  let bundlesChanged = 0
  if (Array.isArray(instance.bundles) && instance.bundles.length > 0) {
    const current = [...(data.dsh?.profile?.bundles ?? [])]
    const same = current.length === instance.bundles.length && instance.bundles.every(name => current.includes(name))
    if (!same) {
      data.dsh = { ...(data.dsh ?? {}), profile: { ...(data.dsh?.profile ?? {}), bundles: [...instance.bundles] } }
      bundlesChanged = instance.bundles.length
    }
  }

  // One manifest standard: the profile names the bundles it enables (plus the CLI and the
  // few libraries that are not workspace members); everything else is resolved through the
  // bundles' own trees. Redundant entries are what made two instances look like they loaded
  // different code while composing to the identical plugin set.
  let pruned = 0
  if (instance.prune === true) {
    const keep = new Set([
      ...(data.dsh?.profile?.bundles ?? []),
      '@deepseek-ai/dsh',
      '@deepseek-ai/cordis',
      '@deepseek-ai/cordis-plugin-loader',
      '@deepseek-ai/schemastery',
    ])
    for (const name of Object.keys(data.dependencies)) {
      if (name.startsWith('@deepseek-ai/') && !keep.has(name)) { delete data.dependencies[name]; pruned += 1 }
    }
  }

  // One backup per profile, so switching back to an artifact-installed runtime is a copy.
  const backup = join(profile, 'package.json.pre-source-mode')
  if (!DRY) {
    if (!existsSync(backup)) writeFileSync(backup, readFileSync(manifestPath))
    writeFileSync(manifestPath, JSON.stringify(data, null, 2) + '\n')
  }
  console.log(`  ${instance.home}: official ${official}, plugins ${plugins}${pruned === 0 ? '' : `, pruned ${pruned} redundant official entries`}${bundlesChanged === 0 ? '' : `, bundles set to ${bundlesChanged}`}${unresolved.length === 0 ? '' : `, unresolved: ${unresolved.join(', ')}`}`)
}

const byName = packageIndex()
for (const instance of instances) relinkInstance(instance, byName)

console.log('[4/5] verify composed profiles')
const cli = join(base.path, 'apps/cli/lib/bin.js')
for (const instance of instances) {
  const result = spawnSync(node, [cli, '--profile', 'web', '--dump-config'], {
    encoding: 'utf8', env: { ...process.env, DSH_HOME: instance.home },
  })
  const entries = (result.stdout ?? '').split('\n').filter(line => line.startsWith('- id:')).length
  const warnings = (result.stderr ?? '').trim()
  if (result.status !== 0) {
    console.error(`  FAIL ${instance.home} cannot compose; left on the previous build`)
    console.error(warnings.split('\n').slice(0, 5).join('\n'))
    process.exit(1)
  }
  console.log(`  ${instance.home}: ${entries} entries`)
  if (warnings !== '') console.log(`  WARN ${instance.home}:\n    ${warnings.split('\n').slice(0, 5).join('\n    ')}`)
}

if (!RESTART) {
  console.log('[5/5] restart skipped')
  process.exit(0)
}
console.log('[5/5] restart instances')
for (const instance of instances) {
  if (instance.launchd !== undefined) {
    if (instance.launcher !== undefined && existsSync(expand(instance.launcher))) {
      const launcherPath = expand(instance.launcher)
      const text = readFileSync(launcherPath, 'utf8')
      const next = text
        .replace(/^RUNTIME = Path\(.*\)$/m, `RUNTIME = Path("${base.path}")`)
        .replace(/^DSH = .*$/m, 'DSH = RUNTIME / "apps/cli/lib/bin.js"')
      if (next !== text && !DRY) writeFileSync(launcherPath, next)
    }
    run('launchctl', ['kickstart', '-k', instance.launchd])
  } else {
    // The service runs the CLI of whatever DSH_BIN names; in source mode that is the
    // checkout's own entry point, so a pull + build is what the next start executes.
    const unit = instance.service
    const dropinDir = join(homedir(), '.config/systemd/user', `${unit}.service.d`)
    const wrapper = join(homedir(), `.dsh/${unit}-source-launch`)
    if (!DRY) {
      mkdirSync(dropinDir, { recursive: true })
      writeFileSync(wrapper, `#!/bin/sh\nexec ${node} ${join(base.path, 'apps/cli/lib/bin.js')} "$@"\n`, { mode: 0o755 })
      writeFileSync(join(dropinDir, '99-current-runtime.conf'),
        `[Unit]\nConditionPathExists=\nConditionPathExists=${wrapper}\n[Service]\nEnvironment=DSH_BIN=${wrapper}\n`)
      for (const entry of readdirSync(dropinDir)) {
        if (entry.startsWith('99-') && entry !== '99-current-runtime.conf') rmSync(join(dropinDir, entry), { force: true })
      }
      run('systemctl', ['--user', 'daemon-reload'])
    }
    run('systemctl', ['--user', 'restart', instance.service])
  }
  if (!DRY) execFileSync('sleep', ['12'])
  const code = DRY ? 'dry' : (capture('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${instance.port}/`]) ?? '?')
  console.log(`  ${instance.service}: http=${code}`)
}
