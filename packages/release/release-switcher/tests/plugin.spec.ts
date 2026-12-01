import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readLedger, releaseSetId, sha256Hex } from '@deepseek-ai/dsh-release-ledger'
import { ReleaseSwitcher, type ReleaseSwitcherConfig } from '../src/plugin.ts'

/** Directory holding the device under test. */
let root: string

/** Identity of the set the panel may switch to. */
let setId: string

/** Set root the panel may switch to. */
let setRoot: string

/** Unit file the switch would have to rewrite. */
let unitPath: string

/** Config of the device under test, pointing at the temporary directories. */
let config: ReleaseSwitcherConfig

/**
 * Write a set that verifies, so the service discovers something to list.
 * @param directory - set root to create.
 * @param version - product version the set carries.
 */
async function writeSet(directory: string, version: string): Promise<void> {
  const manifest = JSON.stringify({ product: 'dsh', version })
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'release-manifest.json'), manifest, 'utf8')
  await writeFile(join(directory, 'release-set.json'), JSON.stringify({
    version,
    sourceCommit: 'a'.repeat(40),
    manifestSha256: sha256Hex(manifest),
    profileSha256: 'c'.repeat(64),
    plugins: [],
  }), 'utf8')
  await writeFile(join(directory, 'dsh-launch'), '#!/bin/sh\n', { encoding: 'utf8', mode: 0o755 })
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-switcher-plugin-'))
  setId = releaseSetId('0.2.18', 'a'.repeat(40), 'c'.repeat(64))
  setRoot = join(root, 'sets', setId)
  unitPath = join(root, 'dsh.service')
  await writeSet(setRoot, '0.2.18')
  await writeFile(unitPath, '[Service]\nExecStart=/bin/true\n', 'utf8')
  config = {
    setsRoot: join(root, 'sets'),
    ledgerPath: join(root, 'ledger.jsonl'),
    intentPath: join(root, 'intent.json'),
    unitPath,
    unitName: 'dsh',
    unitScope: 'user',
    launchUrlFile: join(root, 'bootstrap-url.txt'),
    probeSessionId: 'probe-session',
    applyDelayMs: 0,
  }
})

/**
 * Build a context that answers the two services the plugin touches.
 * @returns the context and the routes the plugin registered.
 */
function contextOf(): { ctx: Context; routes: { path: string; fetch: (request: Request) => Promise<Response> }[] } {
  const ctx = new Context()
  const routes: { path: string; fetch: (request: Request) => Promise<Response> }[] = []
  ctx.provide('connection', {
    fetch: {
      register: (route: { path: string; fetch: (request: Request) => Promise<Response> }) => {
        routes.push(route)
        return () => {}
      },
    },
  })
  return { ctx, routes }
}

/**
 * Mount the service on a fresh context.
 * @returns the context, the routes, and the mounted service.
 */
function mount(): {
  ctx: Context
  routes: { path: string; fetch: (request: Request) => Promise<Response> }[]
  service: ReleaseSwitcher
} {
  const { ctx, routes } = contextOf()
  const service = new ReleaseSwitcher(ctx, config)
  return { ctx, routes, service }
}

/**
 * Mount the service with no switchable unit, as a read-only device would.
 * @returns the context and the mounted service.
 */
function mountReadOnly(): { ctx: Context; service: ReleaseSwitcher } {
  const { ctx } = contextOf()
  const service = new ReleaseSwitcher(ctx, {
    setsRoot: config.setsRoot,
    ledgerPath: config.ledgerPath,
    intentPath: config.intentPath,
  })
  return { ctx, service }
}

describe('ReleaseSwitcher over a real device directory', () => {
  it('lists the sets on disk and reports that this device may switch', async () => {
    const { ctx, service } = mount()
    try {
      const status = await service.status()
      expect(status.switching).toBe(true)
      expect(status.sets.map(set => set.id)).toEqual([setId])
      expect(status.pending).toBeNull()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('records a switch and shows it as pending without restarting anything yet', async () => {
    const { ctx, service } = mount()
    try {
      expect(await service.queueSwitch(setId)).toEqual({ id: setId, phase: 'judge' })
      const intent = JSON.parse(await readFile(config.intentPath, 'utf8')) as { target: { setRoot: string } }
      expect(intent.target.setRoot).toBe(setRoot)
      const pending = (await service.status()).pending
      expect(pending?.phase).toBe('judge')
      expect(pending?.targetSetId).toBe(setId)
      expect(typeof pending?.requestedAt).toBe('string')
      expect(await readFile(unitPath, 'utf8')).toBe('[Service]\nExecStart=/bin/true\n')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a second switch while one is still pending', async () => {
    const { ctx, service } = mount()
    try {
      await service.queueSwitch(setId)
      await expect(service.queueSwitch(setId)).rejects.toThrow(/already pending/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports an unreadable pending switch instead of hiding it', async () => {
    const { ctx, service } = mount()
    try {
      await writeFile(config.intentPath, '{not json', 'utf8')
      const status = await service.status()
      expect(status.pending).toBeNull()
      expect(status.pendingError).toContain('not JSON')
      expect(await service.queueSwitch(setId).then(() => null, (error: unknown) => (error as Error).message)).toContain('cannot be read')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('switches a set whose directory is not named after its identity', async () => {
    const alias = join(root, 'sets', 'latest')
    await writeSet(alias, '0.2.18')
    const { ctx, service } = mount()
    try {
      expect(await service.queueSwitch(setId)).toEqual({ id: setId, phase: 'judge' })
      const intent = JSON.parse(await readFile(config.intentPath, 'utf8')) as { target: { setRoot: string } }
      expect(['latest', setId].map(name => join(root, 'sets', name))).toContain(intent.target.setRoot)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a set that carries no launcher, because the unit would not start it', async () => {
    const bare = join(root, 'sets', 'bare-set')
    await mkdir(bare, { recursive: true })
    const manifest = JSON.stringify({ product: 'dsh', version: '0.2.18' })
    await writeFile(join(bare, 'release-manifest.json'), manifest, 'utf8')
    await writeFile(join(bare, 'release-set.json'), JSON.stringify({
      version: '0.2.18',
      sourceCommit: 'a'.repeat(40),
      manifestSha256: sha256Hex(manifest),
      profileSha256: 'e'.repeat(64),
      plugins: [],
    }), 'utf8')
    const bareId = releaseSetId('0.2.18', 'a'.repeat(40), 'e'.repeat(64))
    const { ctx, service } = mount()
    try {
      await expect(service.queueSwitch(bareId)).rejects.toThrow(/has no executable/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a switch it could not roll back from', async () => {
    const { ctx, service } = mount()
    try {
      await writeFile(config.ledgerPath, `${JSON.stringify({
        ts: '2026-12-01T10:00:00.000Z',
        device: 'home',
        releaseSetId: '0.2.16-gone-11111111',
        fromReleaseSetId: null,
        actor: 'cli',
        manifestSha256: 'd'.repeat(64),
        profileSha256: 'b'.repeat(64),
        filteredPlugins: [],
        healthGate: { version: '0.2.16', localPort401: true, processPath: '/old/dsh-launch', requiredPluginsActive: true, imageUploadOk: true, clientBundlesOk: true },
        result: 'committed',
        rollbackTo: null,
        durationMs: 0,
        logPath: null,
      })}\n`, 'utf8')
      await expect(service.queueSwitch(setId)).rejects.toThrow(/rollback target cannot be named/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a set that is not materialized here, and refuses everything without a unit', async () => {
    const { ctx, service } = mount()
    const readOnly = mountReadOnly()
    try {
      await expect(service.queueSwitch('0.2.17-missing-00000000')).rejects.toThrow(/not materialized/)
      await expect(readOnly.service.queueSwitch(setId)).rejects.toThrow(/needs a unit, a launch token file, and a probe session/)
    } finally {
      await ctx.fiber.dispose()
      await readOnly.ctx.fiber.dispose()
    }
  })

  it('records a refused activation instead of restarting into a unit it cannot pin', async () => {
    const { ctx, service } = mount()
    try {
      await service.queueSwitch(setId)
      service.applyQueued()
      await vi.waitFor(async () => {
        const ledger = await readLedger(config.ledgerPath)
        expect(ledger.entries).toHaveLength(1)
      }, { timeout: 5_000 })
      const ledger = await readLedger(config.ledgerPath)
      expect(ledger.entries[0]?.result).toBe('failed')
      expect(ledger.entries[0]?.releaseSetId).toBe(setId)
      expect(await readdir(root)).not.toContain('intent.json')
      expect(await readFile(unitPath, 'utf8')).toBe('[Service]\nExecStart=/bin/true\n')
      expect((await service.status()).pending).toBeNull()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serves the status route with the pending switch a restart will act on', async () => {
    const { ctx, routes, service } = mount()
    try {
      await service.queueSwitch(setId)
      const status = routes.find(route => route.path === '/api/release/status')
      expect(status).toBeDefined()
      const response = await (status as { fetch: (request: Request) => Promise<Response> }).fetch(new Request('http://127.0.0.1:3085/api/release/status'))
      expect(response.status).toBe(200)
      const body = await response.json() as { switching: boolean; pending: { phase: string } | null }
      expect(body.switching).toBe(true)
      expect(body.pending?.phase).toBe('judge')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
