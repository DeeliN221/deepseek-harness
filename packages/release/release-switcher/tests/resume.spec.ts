import { describe, expect, it } from 'vitest'
import type { HealthGateObservation, LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import type { SwitchIntent } from '../src/intent.ts'
import { resumeIntent, type ResumePorts } from '../src/resume.ts'

/** An observation that passes for the set the intent names. */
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
  filteredPlugins: [],
}

/**
 * Build ports that record what they were asked to do.
 * @param observation - what the probe reports.
 * @returns the ports and the recorded entries.
 */
function portsOf(observation: HealthGateObservation): { ports: ResumePorts; entries: LedgerEntry[] } {
  const entries: LedgerEntry[] = []
  return {
    entries,
    ports: {
      probe: async () => observation,
      activate: async () => {},
      restart: async () => {},
      append: async (entry) => { entries.push(entry) },
    },
  }
}

describe('resumeIntent', () => {
  it('commits a healthy target and records it', async () => {
    const { ports, entries } = portsOf(HEALTHY)
    const result = await resumeIntent(INTENT, ports)
    expect(result.decision.kind).toBe('commit')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.result).toBe('committed')
    expect(entries[0]?.releaseSetId).toBe('S2')
  })

  it('asks for the rollback without writing a terminal entry yet', async () => {
    const { ports, entries } = portsOf({ ...HEALTHY, imageUploadOk: false })
    const result = await resumeIntent(INTENT, ports)
    expect(result.decision.kind).toBe('rollback')
    expect(result.entry).toBeNull()
    expect(entries).toEqual([])
  })

  it('judges the rollback against the previous set root once the intent says so', async () => {
    const { ports, entries } = portsOf({ ...HEALTHY, processPath: '/sets/s1/dsh-launch' })
    const result = await resumeIntent({ ...INTENT, phase: 'rollback' }, ports)
    expect(result.decision.kind).toBe('commit')
    expect(entries[0]?.result).toBe('rolled-back')
    expect(entries[0]?.rollbackTo).toBe('S1')
  })

  it('fails a rollback that runs from the wrong directory', async () => {
    const { ports, entries } = portsOf({ ...HEALTHY, processPath: '/sets/s2/dsh-launch' })
    const result = await resumeIntent({ ...INTENT, phase: 'rollback' }, ports)
    expect(result.decision.kind).toBe('failed')
    expect(entries[0]?.result).toBe('failed')
  })

  it('fails a first switch with no previous set instead of looping', async () => {
    const { ports, entries } = portsOf({ ...HEALTHY, requiredPluginsActive: false })
    const result = await resumeIntent({ ...INTENT, previous: null }, ports)
    expect(result.decision.kind).toBe('failed')
    expect(entries).toHaveLength(1)
  })
})
