/** Real archive/Node fixtures for product transitive closure, peer identities and cache-independent failure. */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { gzipSync } from 'node:zlib'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createProductClosure, snapshotLocator, verifyIntegrity } from './product-closure.ts'
import { installProduct, verifyProduct } from './offline-install.mjs'

const owned: string[] = []
afterEach(() => { for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-product-fixture-')); owned.push(root)
  const artifact = join(root, 'artifact'), repository = join(root, 'repository')
  mkdirSync(artifact); mkdirSync(join(repository, 'scripts/release'), { recursive: true })
  for (const file of ['offline-install.mjs', 'startup-observer.mjs']) copyFileSync(resolve(import.meta.dirname, file), join(repository,
    'scripts/release', file))
  writeFileSync(join(repository, 'pnpm-workspace.yaml'), '{}\n')
  const packages: Record<string, { resolution: { integrity: string }; os?: string[]; cpu?: string[]; libc?: string[] }> = {},
    snapshots: Record<string, unknown> = {}, importer: Record<string, unknown> = { dependencies: {} }
  const downloads = new Map<string, Uint8Array>()
  function archive(manifest: Record<string, unknown>, code = 'module.exports = 1\n', prefix = 'package') {
    const folder = mkdtempSync(join(root, 'source-')), path = join(folder, prefix); mkdirSync(path)
    writeFileSync(join(path, 'package.json'), JSON.stringify({ main: 'index.cjs', ...manifest }))
    writeFileSync(join(path, 'index.cjs'), code)
    const output = join(folder, 'package.tgz'), result = spawnSync('tar', ['-czf', output, '-C', folder, prefix], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(result.stderr)
    return readFileSync(output)
  }
  function external(name: string, version: string, extra: Record<string, unknown> = {}, code?: string, prefix = 'package') {
    const bytes = archive({ name, version, ...extra }, code, prefix)
    packages[`${name}@${version}`] = { ...extra,
      resolution: { integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` } }
    downloads.set(`https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`, bytes)
    snapshots[`${name}@${version}`] = {}
  }
  function entry(dependencies: Record<string, string>, refs: Record<string, string>, code = 'module.exports = 42\n') {
    const manifest = { name: '@deepseek-ai/product-fixture', version: '0.0.1', dependencies }
    const path = join(repository, 'packages/app'); mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'package.json'),
      JSON.stringify(manifest))
    importer.dependencies = Object.fromEntries(Object.entries(refs).map(([name, version]) => [name, { specifier: dependencies[name],
      version }]))
    writeFileSync(join(artifact, 'entry.tgz'), archive(manifest, code))
  }
  const build = async (lockExtra: Record<string, unknown> = {}) => {
    writeFileSync(join(repository, 'pnpm-lock.yaml'), JSON.stringify({ packages, snapshots, importers: { 'packages/app': importer },
      ...lockExtra }))
    return createProductClosure({ root: repository, destination: artifact, sourceCommit: 'fixture-source',
      targets: [{ id: 'linux-x64-glibc', platform: 'linux', arch: 'x64', libc: 'glibc' }], fetchBytes: async (url) => {
        const bytes = downloads.get(url); if (!bytes) throw new Error(`fixture official archive missing ${url}`); return bytes
      } })
  }
  return { root, artifact, entry, external, snapshots, packages, downloads, build }
}

describe('offline product closure', () => {
  it('installs recursive external dependencies and preserves two versions with real Node resolution', async () => {
    const f = fixture()
    f.external('leaf', '1.0.0', {}, 'module.exports = "one"\n')
    f.external('leaf', '2.0.0', {}, 'module.exports = "two"\n')
    f.external('parent', '1.0.0', { dependencies: { leaf: '^1.0.0' } }, 'module.exports = require("leaf")\n')
    f.snapshots['parent@1.0.0'] = { dependencies: { leaf: '1.0.0' } }
    f.entry({ parent: '1.0.0', second: 'npm:leaf@2.0.0' }, { parent: '1.0.0', second: 'leaf@2.0.0' },
      'module.exports = [require("parent"), require("second")]\n')
    const plan = await f.build()
    expect(plan.nodes).toHaveLength(4)
    const destination = join(f.root, 'installed')
    expect(installProduct(f.artifact, destination, 'linux-x64-glibc', plan).packages).toBe(4)
    const run = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("@deepseek-ai/product-fixture")))'],
      { cwd: destination, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: join(f.root, 'empty-home'), NODE_OPTIONS: '' } })
    expect(run.status, run.stderr).toBe(0); expect(run.stdout.trim()).toBe('["one","two"]')
  })
  it('keeps same-version peer contexts distinct, aliases intact and shared identities singleton', async () => {
    const f = fixture()
    f.external('host', '1.0.0', {}, 'module.exports = {version: 1}\n'); f.external('host', '2.0.0', {}, 'module.exports = {version: 2}\n')
    f.external('consumer', '1.0.0', { peerDependencies: { host: '*' } }, 'module.exports = require("host")\n')
    f.snapshots['consumer@1.0.0(host@1.0.0)'] = { dependencies: { host: '1.0.0' } }
    f.snapshots['consumer@1.0.0(host@2.0.0)'] = { dependencies: { host: '2.0.0' } }
    f.entry({ first: 'npm:consumer@1.0.0', again: 'npm:consumer@1.0.0', second: 'npm:consumer@1.0.0' },
      { first: 'consumer@1.0.0(host@1.0.0)', again: 'consumer@1.0.0(host@1.0.0)', second: 'consumer@1.0.0(host@2.0.0)' },
      'module.exports = [require("first") === require("again"), require("first") === require("second"), ' +
      'require("first").version, require("second").version]\n')
    const plan = await f.build(); expect(plan.nodes).toHaveLength(5)
    const destination = join(f.root, 'installed'); installProduct(f.artifact, destination, 'linux-x64-glibc', plan)
    const run = spawnSync(process.execPath, ['-e', 'console.log(JSON.stringify(require("@deepseek-ai/product-fixture")))'],
      { cwd: destination, encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0); expect(run.stdout.trim()).toBe('[true,false,1,2]')
  })
  it('provides unambiguous root fallbacks for a helper loading its entry-owned optional sibling', async () => {
    const f = fixture(); f.external('platform-binding', '1.0.0', {}, 'module.exports = "binding"\n')
    f.external('shared-loader', '1.0.0', {}, 'module.exports = () => require("platform-binding")\n')
    f.external('native-entry', '1.0.0', { dependencies: { 'shared-loader': '1' }, optionalDependencies: { 'platform-binding': '1' } },
      'module.exports = require("shared-loader")()\n')
    f.snapshots['native-entry@1.0.0'] = { dependencies: { 'shared-loader': '1.0.0' },
      optionalDependencies: { 'platform-binding': '1.0.0' } }
    f.entry({ 'native-entry': '1' }, { 'native-entry': '1.0.0' }, 'module.exports = require("native-entry")\n')
    const plan = await f.build(); expect(plan.targets[0]!.fallbacks['platform-binding']).toBeDefined()
    const destination = join(f.root, 'installed'); installProduct(f.artifact, destination, 'linux-x64-glibc', plan)
    const run = spawnSync(process.execPath, ['-e', 'console.log(require("@deepseek-ai/product-fixture"))'], { cwd: destination,
      encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0); expect(run.stdout.trim()).toBe('binding')
  })
  it('leaves ambiguous undeclared names unresolved and refuses a forged fallback choice', async () => {
    const f = fixture(); f.external('leaf', '1.0.0'); f.external('leaf', '2.0.0')
    f.external('helper', '1.0.0', {}, 'module.exports = () => require("leaf")\n')
    f.entry({ first: 'npm:leaf@1', second: 'npm:leaf@2', helper: '1' }, { first: 'leaf@1.0.0', second: 'leaf@2.0.0', helper: '1.0.0' },
      'module.exports = require("helper")()\n')
    const plan = await f.build(); expect(plan.targets[0]!.fallbacks.leaf).toBeUndefined()
    const destination = join(f.root, 'installed'); installProduct(f.artifact, destination, 'linux-x64-glibc', plan)
    const run = spawnSync(process.execPath, ['-e', 'require("@deepseek-ai/product-fixture")'], { cwd: destination, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: join(f.root, 'empty-home'), NODE_PATH: '' } })
    expect(run.status).toBe(1); expect(run.stderr).toContain("Cannot find module 'leaf'"); expect(run.stderr).toContain('MODULE_NOT_FOUND')
    plan.targets[0]!.fallbacks.leaf = plan.nodes.find(node => node.name === 'leaf')!.id
    expect(() => installProduct(f.artifact, join(f.root, 'forged'), 'linux-x64-glibc',
      plan)).toThrow('Ambiguous or foreign product fallback')
  })
  it('keeps explicit roots and nearest declared edges ahead of fallback resolution, entirely inside the new root', async () => {
    const f = fixture(); f.external('leaf', '1.0.0', {}, 'module.exports = "one"\n'); f.external('leaf', '2.0.0', {},
      'module.exports = "two"\n')
    f.external('parent', '1.0.0', { dependencies: { leaf: '2' } },
      'module.exports = {value: require("leaf"), path: require.resolve("leaf")}\n')
    f.snapshots['parent@1.0.0'] = { dependencies: { leaf: '2.0.0' } }
    f.entry({ first: 'npm:leaf@1', second: 'npm:leaf@2', parent: '1' }, { first: 'leaf@1.0.0', second: 'leaf@2.0.0', parent: '1.0.0' },
      'module.exports = require("parent")\n')
    const plan = await f.build(), graph = plan.targets[0]!
    graph.roots.leaf = plan.nodes.find(node => node.name === 'leaf' && node.version === '1.0.0')!.id
    graph.fallbacks['@deepseek-ai/product-fixture'] = graph.roots['@deepseek-ai/product-fixture']!
    const destination = join(f.root, 'installed'); installProduct(f.artifact, destination, 'linux-x64-glibc', plan)
    const ambient = join(f.root, 'ambient', 'leaf'); mkdirSync(ambient, { recursive: true }); writeFileSync(join(ambient, 'index.js'),
      'throw new Error("ambient Node path must not load")')
    const run = spawnSync(process.execPath, ['-e',
      'console.log(JSON.stringify({root: require("leaf"), rootPath: require.resolve("leaf"), ' +
      'parent: require("@deepseek-ai/product-fixture")}))'],
    { cwd: destination, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: join(f.root, 'empty-home'), NODE_PATH: join(f.root, 'ambient') } })
    expect(run.status, run.stderr).toBe(0)
    const value = JSON.parse(run.stdout) as { root: string; rootPath: string; parent: { value: string; path: string } }
    expect(value.root).toBe('one'); expect(value.parent.value).toBe('two')
    for (const path of [value.rootPath, value.parent.path]) expect(path.startsWith(destination + '/.dsh-store/')).toBe(true)
  })
  it('installs official DefinitelyTyped-style archive roots without rewriting source bytes', async () => {
    const f = fixture(); f.external('@types/fixture', '1.0.0', {}, 'module.exports = 13\n', 'fixture')
    f.entry({ '@types/fixture': '1' }, { '@types/fixture': '1.0.0' }, 'module.exports = require("@types/fixture")\n')
    const plan = await f.build(); expect(plan.nodes.find(row => row.name === '@types/fixture')?.archivePrefix).toBe('fixture')
    const destination = join(f.root, 'installed'); installProduct(f.artifact, destination, 'linux-x64-glibc', plan)
    const run = spawnSync(process.execPath, ['-e', 'console.log(require("@deepseek-ai/product-fixture"))'], { cwd: destination,
      encoding: 'utf8' })
    expect(run.status, run.stderr).toBe(0); expect(run.stdout.trim()).toBe('13')
  })
  it('rejects missing transitive frozen metadata instead of falling back to a registry', async () => {
    const f = fixture(); f.external('parent', '1.0.0', { dependencies: { absent: '^1' } }); f.entry({ parent: '1' }, { parent: '1.0.0' })
    await expect(f.build()).rejects.toThrow('Frozen runtime dependency missing')
  })
  it('rejects a required peer absent from the frozen snapshot', async () => {
    const f = fixture(); f.external('consumer', '1.0.0', { peerDependencies: { host: '*' } }); f.entry({ consumer: '1' },
      { consumer: '1.0.0' })
    await expect(f.build()).rejects.toThrow('Frozen runtime dependency missing')
  })
  it('records foreign optional exclusions without silently dropping selected optional payloads', async () => {
    const f = fixture(); f.external('linux-native', '1.0.0', { os: ['linux'] }); f.external('darwin-native', '1.0.0', { os: ['darwin'] })
    f.external('wrapper', '1.0.0', { optionalDependencies: { 'linux-native': '1', 'darwin-native': '1' } })
    f.downloads.delete('https://registry.npmjs.org/darwin-native/-/darwin-native-1.0.0.tgz')
    f.snapshots['wrapper@1.0.0'] = { optionalDependencies: { 'linux-native': '1.0.0', 'darwin-native': '1.0.0' } }
    f.entry({ wrapper: '1' }, { wrapper: '1.0.0' })
    const plan = await f.build(), graph = plan.targets[0]
    expect(Object.keys(graph!.packages)).toHaveLength(3)
    expect(graph!.excluded).toEqual([expect.objectContaining({ name: 'darwin-native' })])
  })
  it('rejects a tampered bundled startup observer', async () => {
    const f = fixture(); f.entry({}, {}); const plan = await f.build()
    writeFileSync(join(f.artifact, 'startup-observer.mjs'), 'tampered')
    expect(() => verifyProduct(f.artifact, plan, 'linux-x64-glibc')).toThrow('startup observer digest mismatch')
  })
  it('fails closed when the lock records a patch with no workspace patch', async () => {
    const f = fixture(); f.external('leaf', '1.0.0'); f.entry({ leaf: '1' }, { leaf: '1.0.0' })
    await expect(f.build({ patchedDependencies: { 'leaf@1.0.0': 'a'.repeat(64) } })).rejects.toThrow('no matching workspace patch')
  })
  it('rejects wrong official integrity before making an installable product plan', async () => {
    const f = fixture(); f.external('leaf', '1.0.0'); f.entry({ leaf: '1' }, { leaf: '1.0.0' })
    f.packages['leaf@1.0.0']!.resolution.integrity = 'sha512-wrong'
    await expect(f.build()).rejects.toThrow('integrity mismatch')
    expect(existsSync(join(f.artifact, 'product-closure.json'))).toBe(false)
  })
  it.each(['missing', 'corrupt'] as const)('fails closed for %s bundled bytes even with a warm ambient cache', async (mode) => {
    const f = fixture(); f.external('leaf', '1.0.0'); f.entry({ leaf: '1' }, { leaf: '1.0.0' }); const plan = await f.build()
    const node = plan.nodes.find(row => row.name === 'leaf')!, path = join(f.artifact, node.artifact), cache = join(f.root,
      'warm-cache'); mkdirSync(cache)
    writeFileSync(join(cache, 'available.tgz'), readFileSync(path))
    if (mode === 'missing') rmSync(path); else writeFileSync(path, 'corrupt')
    const old = process.env.npm_config_cache; process.env.npm_config_cache = cache
    try { expect(() => installProduct(f.artifact, join(f.root, 'installed'), 'linux-x64-glibc', plan)).toThrow()
      expect(existsSync(join(f.root, 'installed'))).toBe(false) }
    finally { if (old === undefined) delete process.env.npm_config_cache; else process.env.npm_config_cache = old }
  })
  it.each(['1', '2'] as const)('rejects malicious tar link type %s before any write outside the installation', async (type) => {
    const f = fixture(), outside = join(f.root, 'outside'); mkdirSync(outside)
    const sentinel = join(outside, 'sentinel'); writeFileSync(sentinel, 'unchanged')
    f.entry({}, {})
    const chunks: Buffer[] = []
    const add = (name: string, kind: string, link = '', contents = '') => {
      const data = Buffer.from(contents), header = Buffer.alloc(512)
      header.write(name, 0, 100); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
      header.write(data.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136); header.fill(32, 148, 156)
      header.write(kind, 156); header.write(link, 157, 100); header.write('ustar\0', 257)
      const sum = header.reduce((total, byte) => total + byte, 0); header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512))
    }
    add('package/package.json', '0', '', JSON.stringify({ name: '@deepseek-ai/product-fixture', version: '0.0.1' }))
    add('package/escape', type, type === '1' ? sentinel : outside)
    add(type === '1' ? 'package/escape' : 'package/escape/new-file', '0', '', 'malicious overwrite')
    chunks.push(Buffer.alloc(1024)); writeFileSync(join(f.artifact, 'entry.tgz'), gzipSync(Buffer.concat(chunks)))
    const plan = await f.build()
    expect(() => installProduct(f.artifact, join(f.root, 'installed'), 'linux-x64-glibc', plan)).toThrow('Unsafe product archive link')
    expect(readFileSync(sentinel, 'utf8')).toBe('unchanged'); expect(existsSync(join(outside, 'new-file'))).toBe(false)
  })
  it('parses scoped aliases and rejects a false SRI', () => {
    expect(snapshotLocator('alias', '@scope/pkg@1.0.0(peer@2.0.0)')).toBe('@scope/pkg@1.0.0(peer@2.0.0)')
    expect(snapshotLocator('@agent/sdk', '1.4.0(zod@4.6.6)')).toBe('@agent/sdk@1.4.0(zod@4.6.6)')
    expect(() =>{  verifyIntegrity(Buffer.from('bytes'), 'sha512-wrong') }).toThrow('integrity mismatch')
  })
})
