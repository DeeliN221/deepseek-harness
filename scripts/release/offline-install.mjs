/** Install a verified product graph using only its bundled bytes; no resolver or lifecycle scripts. */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { posix } from 'node:path'

/** Hash exact payload bytes. */
export function payloadDigest(bytes) { return createHash('sha256').update(bytes).digest('hex') }
const packageName = name => typeof name === 'string' && /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) && !name.split('/').some(part => part === '.' || part === '..')
const within = (root, path) => path === root || (!relative(root, path).startsWith(`..${sep}`) && relative(root, path) !== '..' && !isAbsolute(relative(root, path)))
const tar = (args, input) => {
  const result = spawnSync('tar', args, { input, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.error || result.status !== 0) throw new Error(`product archive: ${result.error?.message ?? result.stderr}`)
  return result.stdout
}

/** Validate archive paths and links before invoking either GNU or BSD tar. */
export function validateProductArchive(bytes, prefix = 'package') {
  if (typeof prefix !== 'string' || !prefix || /[\/\\\0\r\n]/.test(prefix) || prefix.startsWith('-') || ['.', '..'].includes(prefix)) throw new Error('Unsafe product archive prefix')
  const contents = gunzipSync(bytes), field = (header, start, length) => header.subarray(start, start + length).toString().replace(/\0.*$/s, '')
  let offset = 0, pending = {}, global = {}, count = 0
  const safe = path => typeof path === 'string' && !path.includes('\\') && !path.startsWith('/') && !path.split('/').includes('..') && (path === prefix || path.startsWith(`${prefix}/`))
  while (offset + 512 <= contents.length) {
    const header = contents.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8)
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > contents.length) throw new Error('Unsafe product archive size')
    const data = contents.subarray(offset + 512, offset + 512 + size), type = field(header, 156, 1)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x' || type === 'g') {
      const values = {}; let cursor = 0
      while (cursor < data.length) {
        const space = data.indexOf(32, cursor), length = Number.parseInt(data.subarray(cursor, space).toString(), 10)
        if (space < cursor || !Number.isSafeInteger(length) || length <= space - cursor + 1 || cursor + length > data.length) throw new Error('Unsafe product PAX record')
        const record = data.subarray(space + 1, cursor + length - 1).toString(), equal = record.indexOf('=')
        const key = record.slice(0, equal)
        if (key.startsWith('GNU.sparse') || equal < 1) throw new Error('Unsupported sparse product archive')
        values[key] = record.slice(equal + 1); cursor += length
      }
      if (type === 'g') { if (values.path || values.linkpath || values.size) throw new Error('Unsafe global product PAX path'); global = { ...global, ...values } }
      else pending = { ...pending, ...values }
      continue
    }
    if (type === 'L' || type === 'K') { pending[type === 'L' ? 'path' : 'linkpath'] = data.toString().replace(/\0.*$/s, ''); continue }
    const metadata = { ...global, ...pending }; pending = {}
    const prefix = field(header, 345, 155), name = metadata.path ?? `${prefix ? `${prefix}/` : ''}${field(header, 0, 100)}`
    if (!safe(name) || !['', '0', '1', '2', '5'].includes(type) || (metadata.size !== undefined && Number(metadata.size) !== size)) throw new Error(`Unsafe product archive path/type: ${name}`)
    if (type === '1' || type === '2') {
      const link = metadata.linkpath ?? field(header, 157, 100)
      const target = type === '2' ? posix.join(posix.dirname(name), link) : link
      if (posix.isAbsolute(link) || !safe(posix.normalize(target))) throw new Error(`Unsafe product archive link: ${name}`)
    }
    count += 1
  }
  if (!count) throw new Error('Empty product archive')
}

/** Validate every selected byte before making an installation; ambient caches are never consulted. */
export function verifyProduct(artifactRoot, plan, targetId) {
  if (plan.schemaVersion !== 1 || !Array.isArray(plan.nodes) || !Array.isArray(plan.targets)) throw new Error('Unsupported product closure schema')
  const target = plan.targets.find(row => row.id === targetId)
  if (!target) throw new Error(`Product does not declare target ${targetId}`)
  const root = realpathSync(artifactRoot), ids = new Map()
  if (payloadDigest(readFileSync(join(root, 'offline-install.mjs'))) !== plan.installerSha256) throw new Error('Product installer digest mismatch')
  if (plan.lockFile !== 'sources/pnpm-lock.yaml' || payloadDigest(readFileSync(join(root, plan.lockFile))) !== plan.lockSha256) throw new Error('Product source lock digest mismatch')
  if (payloadDigest(readFileSync(join(root, 'startup-observer.mjs'))) !== plan.observerSha256) throw new Error('Product startup observer digest mismatch')
  for (const node of plan.nodes) {
    if (!/^[a-f0-9]{64}$/.test(node.id) || ids.has(node.id) || !packageName(node.name) || typeof node.version !== 'string') throw new Error('Invalid or duplicate product node')
    ids.set(node.id, node)
  }
  if (!target.packages || !target.roots || !Object.keys(target.roots).length) throw new Error('Product graph has no roots')
  const checked = new Map()
  for (const [id, edges] of Object.entries(target.packages)) {
    const node = ids.get(id)
    if (!node || !edges.dependencies || typeof node.artifact !== 'string' || isAbsolute(node.artifact) || node.artifact.split(/[\\/]/).includes('..')) throw new Error('Invalid product graph edge or payload')
    const archive = realpathSync(join(root, node.artifact))
    if (!within(root, archive) || !lstatSync(archive).isFile()) throw new Error('Product payload escapes artifact')
    const bytes = readFileSync(archive)
    if (bytes.length !== node.bytes || payloadDigest(bytes) !== node.sha256) throw new Error(`Product payload digest mismatch: ${node.name}@${node.version}`)
    for (const [alias, child] of Object.entries(edges.dependencies)) if (!packageName(alias) || !target.packages[child]) throw new Error(`Missing product dependency ${node.name} -> ${alias}`)
    checked.set(id, { node, archive, edges })
  }
  for (const [alias, id] of Object.entries(target.roots)) if (!packageName(alias) || !checked.has(id)) throw new Error(`Missing product root ${alias}`)
  if (!target.fallbacks || typeof target.fallbacks !== 'object') throw new Error('Product graph lacks its frozen fallback mapping')
  for (const [alias, id] of Object.entries(target.fallbacks)) {
    const candidates = [...checked.values()].filter(value => value.node.name === alias)
    if (!packageName(alias) || candidates.length !== 1 || candidates[0].node.id !== id) throw new Error(`Ambiguous or foreign product fallback ${alias}`)
  }
  return { target, checked }
}

/** Materialize the single product installation design; preserve peer variants and dependency aliases. */
export function installProduct(artifactRoot, destination, targetId, plan = JSON.parse(readFileSync(join(artifactRoot, 'product-closure.json'), 'utf8'))) {
  const { target, checked } = verifyProduct(artifactRoot, plan, targetId)
  const consumer = resolve(destination)
  if (existsSync(consumer) && readdirSync(consumer).length) throw new Error('Product installation requires an empty destination')
  mkdirSync(consumer, { recursive: true })
  const packagePath = node => join(consumer, '.dsh-store', node.id, 'node_modules', ...node.name.split('/'))
  for (const { node, archive } of checked.values()) {
    const bytes = readFileSync(archive)
    if (bytes.length !== node.bytes || payloadDigest(bytes) !== node.sha256) throw new Error(`Product payload changed before extraction: ${node.name}`)
    validateProductArchive(bytes, node.archivePrefix)
    const path = packagePath(node)
    mkdirSync(path, { recursive: true })
    tar(['-xzf', '-', '--strip-components=1', '--no-same-owner', '-C', path], bytes)
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    if (manifest.name !== node.name || manifest.version !== node.version) throw new Error(`Product identity mismatch: ${node.name}@${node.version}`)
    // Reject archive symlinks escaping their package before connecting the product graph.
    for (const entry of readdirSync(path, { recursive: true })) {
      const item = join(path, entry)
      if (lstatSync(item).isSymbolicLink() && !within(path, realpathSync(item))) throw new Error(`Package symlink escapes payload: ${node.name}/${entry}`)
    }
  }
  const link = (directory, alias, child) => {
    const path = join(directory, ...alias.split('/')), actual = packagePath(checked.get(child).node)
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) {
      if (realpathSync(path) !== realpathSync(actual)) throw new Error(`Conflicting product dependency ${alias}`)
      return
    }
    symlinkSync(relative(dirname(path), actual), path, 'dir')
  }
  for (const { node, edges } of checked.values()) {
    const modules = join(consumer, '.dsh-store', node.id, 'node_modules')
    for (const [alias, child] of Object.entries(edges.dependencies)) link(modules, alias, child)
  }
  const modules = join(consumer, 'node_modules')
  for (const [alias, id] of Object.entries(target.roots)) link(modules, alias, id)
  for (const [alias, id] of Object.entries(target.fallbacks)) if (!Object.hasOwn(target.roots, alias)) link(modules, alias, id)
  const bins = join(modules, '.bin')
  mkdirSync(bins, { recursive: true })
  for (const id of Object.values(target.roots)) {
    const { node } = checked.get(id), path = packagePath(node)
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
    const entries = typeof manifest.bin === 'string' ? { [node.name.split('/').at(-1)]: manifest.bin } : manifest.bin ?? {}
    for (const [name, bin] of Object.entries(entries)) {
      const actual = resolve(path, bin)
      if (!/^[a-z0-9_.-]+$/i.test(name) || !within(path, actual) || !lstatSync(actual).isFile()) throw new Error(`Invalid product bin ${node.name}/${name}`)
      chmodSync(actual, lstatSync(actual).mode | 0o111)
      const output = join(bins, name)
      if (existsSync(output)) {
        if (realpathSync(output) !== realpathSync(actual)) throw new Error(`Conflicting product bin ${name}`)
      } else symlinkSync(relative(bins, actual), output)
    }
  }
  writeFileSync(join(consumer, 'product-install.json'), JSON.stringify({ schemaVersion: 1, target: target.id, sourceCommit: plan.sourceCommit, lockSha256: plan.lockSha256, packages: checked.size, roots: target.roots, fallbacks: target.fallbacks, lifecycleScripts: false, registryAccess: false }, null, 2) + '\n')
  return { packages: checked.size, target: target.id }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , artifact, destination, target] = process.argv
  if (!artifact || !destination || !target) throw new Error('usage: node offline-install.mjs <artifact> <empty destination> <declared target>')
  console.log(JSON.stringify(installProduct(artifact, destination, target)))
}
