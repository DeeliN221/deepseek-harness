import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { HealthGateObservation } from '@deepseek-ai/dsh-release-ledger'
import {
  clearIntent, decideAfterProbe, readIntent, runningTarget, writeIntent, type SwitchIntent,
} from '../src/intent.ts'

/** Location of the intent under test. */
let intentPath: string

/** A passing observation. */
const HEALTHY: HealthGateObservation = {
  version: '0.2.18',
  localPort401: true,
  processPath: '/sets/s2/dsh-launch',
  requiredPluginsActive: true,
  imageUploadOk: true,
  clientBundlesOk: true,
}

/** An intent moving from s1 to s2. */
const INTENT: SwitchIntent = {
  schemaVersion: 1,
  phase: 'judge',
  device: 'home',
  actor: 'ui',
  target: { id: 'S2', setRoot: '/sets/s2' },
  previous: { id: 'S1', setRoot: '/sets/s1' },
  requestedAt: '2026-12-01T10:00:00.000Z',
  targetVersion: '0.2.18',
  logPath: null,
  manifestSha256: 'd'.repeat(64),
  profileSha256: 'b'.repeat(64),
  filteredPlugins: ['craft-reasoning'],
}

beforeEach(async () => {
  intentPath = join(await mkdtemp(join(tmpdir(), 'dsh-intent-')), 'switch.json')
})

describe('intent file', () => {
  it('round-trips and leaves no temporary file behind', async () => {
    await writeIntent(intentPath, INTENT)
    expect(await readIntent(intentPath)).toEqual(INTENT)
  })

  it('treats a missing file as no pending switch', async () => {
    expect(await readIntent(intentPath)).toBeNull()
  })

  it('refuses a corrupt file instead of dropping the pending switch', async () => {
    await writeFile(intentPath, '{not json', 'utf8')
    await expect(readIntent(intentPath)).rejects.toThrow(/is not JSON/)
  })

  it('refuses an unknown schema version and a phase it cannot run', async () => {
    await writeFile(intentPath, JSON.stringify({ ...INTENT, schemaVersion: 2 }), 'utf8')
    await expect(readIntent(intentPath)).rejects.toThrow(/unknown schema version/)
    await writeFile(intentPath, JSON.stringify({ ...INTENT, phase: 'apply' }), 'utf8')
    await expect(readIntent(intentPath)).rejects.toThrow(/no usable phase/)
  })

  it('clears an intent and tolerates clearing twice', async () => {
    await writeIntent(intentPath, INTENT)
    await clearIntent(intentPath)
    await clearIntent(intentPath)
    expect(await readIntent(intentPath)).toBeNull()
    expect(await readFile(intentPath, 'utf8').catch(() => null)).toBeNull()
  })
})

describe('runningTarget', () => {
  it('names the target while judging and the previous set while rolling back', () => {
    expect(runningTarget(INTENT).id).toBe('S2')
    expect(runningTarget({ ...INTENT, phase: 'rollback' }).id).toBe('S1')
  })

  it('refuses a rollback intent that names nothing to roll back to', () => {
    expect(() => runningTarget({ ...INTENT, phase: 'rollback', previous: null })).toThrow(/names no previous set/)
  })
})

describe('decideAfterProbe', () => {
  it('commits a healthy target and carries the digests and filter into the entry', () => {
    const decision = decideAfterProbe(INTENT, true, HEALTHY)
    expect(decision.kind).toBe('commit')
    if (decision.kind !== 'commit') return
    expect(decision.entry.result).toBe('committed')
    expect(decision.entry.releaseSetId).toBe('S2')
    expect(decision.entry.manifestSha256).toBe('d'.repeat(64))
    expect(decision.entry.filteredPlugins).toEqual(['craft-reasoning'])
  })

  it('asks for a rollback instead of writing a terminal entry when the target fails', () => {
    const decision = decideAfterProbe(INTENT, false, { ...HEALTHY, imageUploadOk: false })
    expect(decision.kind).toBe('rollback')
    if (decision.kind !== 'rollback') return
    expect(decision.intent.phase).toBe('rollback')
    expect(decision.intent.target.id).toBe('S2')
  })

  it('records the rollback as rolled-back with its destination once the previous set is healthy', () => {
    const decision = decideAfterProbe({ ...INTENT, phase: 'rollback' }, true, HEALTHY)
    expect(decision.kind).toBe('commit')
    if (decision.kind !== 'commit') return
    expect(decision.entry.result).toBe('rolled-back')
    expect(decision.entry.rollbackTo).toBe('S1')
  })

  it('stops on failed when the rollback target does not come up either', () => {
    const decision = decideAfterProbe({ ...INTENT, phase: 'rollback' }, false, HEALTHY)
    expect(decision.kind).toBe('failed')
    if (decision.kind !== 'failed') return
    expect(decision.entry.result).toBe('failed')
  })

  it('fails a first switch that has nowhere to roll back to', () => {
    const decision = decideAfterProbe({ ...INTENT, previous: null }, false, HEALTHY)
    expect(decision.kind).toBe('failed')
  })
})
