#!/usr/bin/env node
/**
 * Push the maintained plugins, then apply them to every DSH instance that loads them.
 *
 * One run: (1) push each plugin repository that has a remote, (2) ask every instance's
 * web profile which of those plugins it loads, (3) bring the instance's checkout of a
 * loaded plugin to the committed revision (git pull where the device has remote
 * credentials, a tarball copy where it does not), and (4) restart the instance when
 * something changed.
 *
 * A plugin an instance does not load is skipped, never installed — the matrix stays
 * whatever the operator chose. The instance running this script is not restarted
 * unless --include-self is passed (that restart would kill the turn that committed).
 *
 * Usage:
 *   node ops/plugin-sync/sync.mjs [--dry-run] [--json] [--include-self] [--only a,b]
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve } from 'node:path'

/** Repository root holding the maintained plugin checkouts (sibling of this repo). */
const PLUGIN_ROOT = process.env.DSH_PLUGIN_ROOT ?? resolve(import.meta.dirname, '../../../plugins')

/** One DSH instance, however its host is reached. */
const INSTANCES = [
  {
    name: 'zzl',
    kind: 'local',
    profile: '/home/xbugs/dsh/users/zzl/harness/profiles/web',
    restart: ['systemctl', '--user', 'restart', 'dsh-zzl.service'],
    self: true,
  },
  {
    name: 'dmh',
    kind: 'local',
    profile: '/home/xbugs/dsh/users/dmh/harness/profiles/web',
    restart: ['systemctl', '--user', 'restart', 'dsh-dmh.service'],
  },
  {
    name: 'mac',
    kind: 'ssh',
    host: 'mac',
    profile: '/Users/xbugs/.dsh/profiles/web',
    pluginRoot: '/Users/xbugs/projects/dsh-dev/plugins',
    restart: 'launchctl kickstart -k gui/501/site.xbugs.dsh',
    credentials: true,
  },
  {
    name: 'work',
    kind: 'ssh-wsl',
    host: 'work',
    profile: '/home/zzl/.dsh/profiles/web',
    pluginRoot: '/home/zzl/projects/dsh-dev/plugins',
    restart: 'systemctl --user restart dsh.service',
    credentials: false,
  },
]

/** Progress line on stderr, so a long run shows where it is. */
function log(message) {
  if (!asJson) console.error(`… ${message}`)
}

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const asJson = argv.includes('--json')
const includeSelf = argv.includes('--include-self')
const onlyIndex = argv.indexOf('--only')
const only = onlyIndex >= 0 ? new Set((argv[onlyIndex + 1] ?? '').split(',').filter(Boolean)) : null

/** Run a command and return trimmed stdout, quoting its own failure. */
function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000, ...options }).trim()
  } catch (error) {
    const detail = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim() || error.message
    throw new Error(`${command} ${args.join(' ')}: ${detail}`)
  }
}

/** Run one shell script on an instance.
 *
 * The WSL hop cannot carry a multi-line script through `bash -lc "<quoted>"`, so it
 * receives the script on stdin and runs `bash -s`. */
function shell(instance, script) {
  if (instance.kind === 'local') return run('/bin/bash', ['-lc', script])
  if (instance.kind === 'ssh') return run('ssh', ['-o', 'BatchMode=yes', instance.host, script])
  return run('ssh', ['-o', 'BatchMode=yes', instance.host, 'wsl.exe -e bash -lc "bash -s"'], { input: script })
}

/** Maintained plugin checkouts, one per directory holding a package.json and .git. */
function pluginRepos() {
  const found = []
  for (const entry of readdirSync(PLUGIN_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(PLUGIN_ROOT, entry.name)
    if (!existsSync(join(dir, 'package.json')) || !existsSync(join(dir, '.git'))) continue
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (typeof manifest.name !== 'string') continue
    if (only !== null && !only.has(entry.name) && !only.has(manifest.name)) continue
    found.push({
      dir,
      dirName: entry.name,
      packageName: manifest.name,
      sha: run('git', ['-C', dir, 'rev-parse', 'HEAD']),
      branch: run('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']),
      hasRemote: run('git', ['-C', dir, 'remote']) !== '',
    })
  }
  return found.sort((a, b) => a.dirName.localeCompare(b.dirName))
}

/** Content identity of one plugin tree, used to skip unchanged copies. */
function treeHash(dir) {
  const hash = createHash('sha256')
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      // Test, coverage and doc trees never reach a runtime; a lean copy still matches.
      if (['test', 'tests', 'docs', 'coverage'].includes(entry.name)) continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (statSync(path).isFile()) hash.update(`${path.slice(dir.length)}\0`).update(readFileSync(path))
    }
  }
  walk(dir)
  return hash.digest('hex')
}

/** Push one plugin repository; pushing an unchanged branch is a no-op. */
function push(repo) {
  if (!repo.hasRemote) return 'no-remote'
  if (dryRun) return 'would-push'
  run('git', ['-C', repo.dir, 'push', 'origin', repo.branch])
  return 'pushed'
}

/** Read one instance's web profile manifest. */
function profileOf(instance) {
  return JSON.parse(shell(instance, `cat ${JSON.stringify(join(instance.profile, 'package.json'))}`))
}

/** Whether one profile declares or enables this plugin.
 *
 * Package names differ from checkout directory names (`dsh-session-memory` ships as
 * `sessions`, `dsh-im` as `@xmanrui/dsh-im`), so a declaration matches on any of the
 * three identities and a link target matches on the checkout directory. */
function declares(manifest, repo) {
  const names = new Set([repo.dirName, repo.packageName])
  const deps = Object.entries(manifest.dependencies ?? {})
  if (deps.some(([key, spec]) => names.has(key) || key.endsWith(`/${repo.dirName}`) || String(spec).includes(`/${repo.dirName}`))) return true
  return (manifest.dsh?.profile?.bundles ?? []).some(bundle => names.has(bundle) || bundle.endsWith(`/${repo.dirName}`))
}

/** Absolute install target of one plugin on one instance, taken from its profile declaration. */
function targetOf(manifest, instance, repo) {
  for (const [key, spec] of Object.entries(manifest.dependencies ?? {})) {
    const text = String(spec)
    if (!text.startsWith('link:') && !text.startsWith('file:')) continue
    const path = text.slice(text.indexOf(':') + 1)
    if (!key.endsWith(`/${repo.dirName}`) && key !== repo.dirName && !`${path}/`.includes(`/${repo.dirName}/`)) continue
    // `dsh-session-memory` declares its link as .../dsh-session-memory/dsh-plugin.
    const trimmed = path.endsWith('/dsh-plugin') ? path.slice(0, -'/dsh-plugin'.length) : path
    return trimmed
  }
  return join(instance.pluginRoot, repo.dirName)
}

/** Physical path of a path that may not exist yet: resolve the deepest existing ancestor. */
function physical(path) {
  let current = resolve(path)
  const rest = []
  while (!existsSync(current)) {
    rest.unshift(basename(current))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return join(realpathSync(current), ...rest)
}

/** Refuse a destructive target outside the plugin roots this tool owns.
 *
 * Compares physical paths, so `..`, a root swapped for a symlink, or a link target
 * that escapes the roots all fail here instead of reaching a `rm -rf`. */
function assertOwned(instance, target) {
  const roots = [instance.pluginRoot, join(dirname(instance.profile), 'plugins')].filter(Boolean)
  const physicalTarget = physical(target)
  const owned = roots.some((root) => {
    const physicalRoot = physical(root)
    const relative = relativePath(physicalRoot, physicalTarget)
    return relative !== '' && !relative.startsWith('..') && !isAbsolute(relative)
  })
  if (!owned) throw new Error(`refusing to write outside the plugin roots: ${target}`)
}

/** Refuse a destructive target by resolving it on the instance that owns it.
 *
 * A local realpath cannot see a remote symlink, so the check runs there; the roots are
 * the instance's plugin directory and its profile's sibling plugins directory. */
function assertOwnedOn(instance, target) {
  const roots = [instance.pluginRoot, join(dirname(instance.profile), 'plugins')].filter(Boolean)
  const script = [
    'python3 - <<\'PY\'',
    'import os, sys',
    'target = os.path.realpath(sys.argv[1])',
    'roots = [os.path.realpath(p) for p in sys.argv[2:]]',
    'ok = any(target != root and (target.startswith(root + os.sep)) for root in roots)',
    'sys.exit(0 if ok else 3)',
    'PY',
  ].join('\n')
  try {
    shell(instance, `${script} ${[target, ...roots].map(p => JSON.stringify(p)).join(' ')}`)
  } catch (error) {
    throw new Error(`refusing to write outside the plugin roots on ${instance.name}: ${target} (${String(error.message).split('\n')[0]})`)
  }
}

/** Bring one remote checkout to the local revision; report whether it moved. */
function updateRemote(instance, repo, target) {
  assertOwned(instance, target)
  if (instance.kind !== 'local') assertOwnedOn(instance, target)
  if (instance.credentials) {
    const state = shell(instance, `test -d ${JSON.stringify(join(target, '.git'))} && echo git || (test -d ${JSON.stringify(target)} && echo dir || echo none)`)
    if (state === 'dir' || state === 'none') {
      // A published package copy, or nothing at all: never overwrite an install this
      // tool did not create. Install the plugin there first, then rerun.
      return { changed: false, via: 'skipped-non-checkout' }
    }
    if (state === 'git') {
      const before = shell(instance, `git -C ${JSON.stringify(target)} rev-parse HEAD`)
      if (before === repo.sha) return { changed: false, via: 'git' }
      if (dryRun) return { changed: true, via: 'git' }
      const merged = shell(instance, [
        'set -euo pipefail',
        `git -C ${JSON.stringify(target)} fetch -q origin`,
        `git -C ${JSON.stringify(target)} merge -q --ff-only origin/${repo.branch}`,
        `git -C ${JSON.stringify(target)} rev-parse HEAD`,
      ].join('\n'))
      if (merged !== repo.sha) throw new Error(`target ${target} did not reach ${repo.sha.slice(0, 8)} (now ${merged.slice(0, 8)})`)
      return { changed: true, via: 'git' }
    }
  }
  const want = treeHash(repo.dir)
  const have = shell(instance, `cat ${JSON.stringify(join(target, '.dsh-plugin-sync.sha'))} 2>/dev/null || true`)
  if (have === want) return { changed: false, via: 'copy' }
  if (dryRun) return { changed: true, via: 'copy' }
  // Stage beside the target and swap only after a complete extraction, so a failed
  // transfer never leaves a half-installed plugin behind.
  const archive = `/tmp/dsh-plugin-sync/${repo.dirName}.tgz`
  const stage = `${target}.new-${Date.now()}`
  shell(instance, `mkdir -p /tmp/dsh-plugin-sync ${JSON.stringify(dirname(target))}`)
  const runtimeTracked = run('git', ['-C', repo.dir, 'ls-files', 'lib']).trim() !== ''
  if (runtimeTracked) {
    const dirty = run('git', ['-C', repo.dir, 'status', '--porcelain', '--untracked-files=normal'])
    if (dirty !== '') throw new Error(`${repo.dirName} has uncommitted files; commit them before syncing`)
    run('git', ['-C', repo.dir, 'archive', '--format=tar.gz', '--prefix', `${repo.dirName}/`, '-o', archive, 'HEAD'])
  } else {
    // The runtime (lib/) is built and untracked here, so the working tree ships; the
    // excludes keep git metadata, dependencies, docs and credential files off the wire.
    run('tar', [
      '-czf', archive,
      '--exclude=.git', '--exclude=node_modules', '--exclude=test', '--exclude=tests',
      '--exclude=docs', '--exclude=coverage', '--exclude=.dsh-plugin-sync.sha',
      '--exclude=.env', '--exclude=.env.*', '--exclude=*.pem', '--exclude=*.key',
      '--exclude=.npmrc',
      '-C', dirname(repo.dir), basename(repo.dir),
    ])
  }
  const payload = readFileSync(archive)
  if (instance.kind === 'ssh') {
    run('ssh', ['-o', 'BatchMode=yes', instance.host, `cat > ${JSON.stringify(archive)}`], { input: payload, timeout: 600_000 })
  } else {
    run('ssh', ['-o', 'BatchMode=yes', instance.host, `wsl.exe -e bash -c ${JSON.stringify(`cat > ${JSON.stringify(archive)}`)}`], { input: payload, timeout: 600_000 })
  }
  const script = [
    'set -euo pipefail',
    // A previous run interrupted between the two moves left only `.old`: restore it first.
    `if [ ! -e ${JSON.stringify(target)} ] && [ -e ${JSON.stringify(`${target}.old`)} ]; then mv ${JSON.stringify(`${target}.old`)} ${JSON.stringify(target)}; fi`,
    `rm -rf ${JSON.stringify(stage)}`,
    `mkdir -p ${JSON.stringify(stage)}`,
    `tar -xzf ${JSON.stringify(archive)} --strip-components=1 -C ${JSON.stringify(stage)}`,
    `printf '%s\\n' ${JSON.stringify(want)} > ${JSON.stringify(join(stage, '.dsh-plugin-sync.sha'))}`,
    `if [ -e ${JSON.stringify(target)} ]; then rm -rf ${JSON.stringify(`${target}.old`)}; mv ${JSON.stringify(target)} ${JSON.stringify(`${target}.old`)}; fi`,
    `mv ${JSON.stringify(stage)} ${JSON.stringify(target)}`,
    `rm -rf ${JSON.stringify(`${target}.old`)}`,
  ].join('\n')
  shell(instance, script)
  return { changed: true, via: 'copy' }
}

/** Record a local instance's current plugin tree hash; changed since the last run when it differs. */
function trackLocal(instance, repo) {
  const dir = '/tmp/dsh-plugin-sync'
  const marker = join(dir, `${instance.name}-${repo.dirName}.sha`)
  const want = treeHash(repo.dir)
  const have = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : ''
  if (have === want) return { changed: false, via: 'source' }
  if (!dryRun) {
    run('mkdir', ['-p', dir])
    writeFileSync(marker, `${want}\n`)
  }
  return { changed: true, via: 'source' }
}

/** Marker recording that an instance still owes a restart. */
function pendingPath(instance) {
  return join('/tmp/dsh-plugin-sync', `pending-${instance.name}`)
}

/** Restart one instance, unless it is this script's own host and not opted in.
 *
 * The pending marker is written before the attempt and cleared only on success, so a
 * failed restart is retried by the next run instead of being forgotten. */
function restart(instance) {
  if (instance.self === true && !includeSelf) return 'skipped-self'
  if (dryRun) return 'would-restart'
  if (instance.kind === 'local') run(instance.restart[0], instance.restart.slice(1))
  else shell(instance, instance.restart)
  run('rm', ['-f', pendingPath(instance)])
  return 'restarted'
}

/** Whether an instance still owes a restart from an earlier failed run. */
function owesRestart(instance) {
  return existsSync(pendingPath(instance))
}

/** Record that an instance owes a restart, including one this run will skip. */
function markPending(instance) {
  if (dryRun) return
  run('mkdir', ['-p', '/tmp/dsh-plugin-sync'])
  writeFileSync(pendingPath(instance), `${new Date().toISOString()}\n`)
}

const repos = pluginRepos()
const report = { dryRun, plugins: [], instances: {}, errors: [] }
for (const repo of repos) {
  try {
    log(`push ${repo.dirName}`)
    report.plugins.push({ plugin: repo.dirName, sha: repo.sha.slice(0, 8), push: push(repo) })
  } catch (error) {
    report.errors.push(`push ${repo.dirName}: ${error.message}`)
  }
}
for (const instance of INSTANCES) {
  const entry = { loaded: [], updated: [], restarted: 'unchanged' }
  report.instances[instance.name] = entry
  try {
    const manifest = profileOf(instance)
    entry.loaded = repos.filter(repo => declares(manifest, repo)).map(repo => repo.dirName)
    if (entry.loaded.length === 0) continue
    let changed = false
    for (const repo of repos.filter(candidate => entry.loaded.includes(candidate.dirName))) {
      log(`${instance.name}: ${repo.dirName}`)
      const outcome = instance.kind === 'local'
        ? trackLocal(instance, repo)
        : updateRemote(instance, repo, targetOf(manifest, instance, repo))
      if (!outcome.changed) continue
      changed = true
      markPending(instance)
      entry.updated.push(`${repo.dirName}(${outcome.via})`)
    }
    changed = changed || owesRestart(instance)
    if (changed) {
      log(`${instance.name}: restart`)
      entry.restarted = restart(instance)
    }
  } catch (error) {
    report.errors.push(`${instance.name}: ${error.message}`)
  }
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`plugins: ${report.plugins.map(item => `${item.plugin}@${item.sha} ${item.push}`).join(', ') || 'none'}`)
  for (const [name, entry] of Object.entries(report.instances)) {
    console.log(`${name}: ${entry.loaded.length} maintained plugin(s)${entry.updated.length > 0 ? `; updated ${entry.updated.join(', ')}` : ''}; restart ${entry.restarted}`)
  }
  for (const error of report.errors) console.error(`error: ${error}`)
}
if (report.errors.length > 0) process.exitCode = 1
