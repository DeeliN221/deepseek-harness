import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex, type HealthGateObservation, type LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import type { SwitchIntent } from '../src/intent.ts'
import { resumeIntent, type ResumePorts } from '../src/resume.ts'

/** Directory holding the two materialized sets under test. */
let root: string

/** Identity and directory of the set being switched to. */
let target: { id: string; setRoot: string }

/** Identity and directory of the set to fall back to. */
let previous: { id: string; setRoot: string }

/**
 * Write a set that verifies, so the resume judges a real installation.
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
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-resume-'))
  target = { id: 'S2', setRoot: join(root, 's2') }
  previous = { id: 'S1', setRoot: join(root, 's1') }
  await writeSet(target.setRoot, '0.2.18')
  await writeSet(previous.setRoot, '0.2.16')
})

/** An observation of a set that came up healthy. */
function healthy(version: string, setRoot: string): HealthGateObservation {
  return {
    version,
    localPort401: true,
    processPath: join(setRoot, 'dsh-launch'),
    requiredPluginsActive: true,
    imageUploadOk: true,
    clientBundlesOk: true,
  }
}

/** An intent moving from the previous set to the target set. */
const INTENT: SwitchIntent = {
  schemaVersion: 1,
  phase: 'judge',
  device: 'home',
  actor: 'ui',
  target: { id: 'S2', setRoot: '' },
  previous: { id: 'S1', setRoot: '' },
  requestedAt: '2026-12-01T10:00:00.000Z',
  targetVersion: '0.2.18',
  logPath: null,
  manifestSha256: 'd'.repeat(64),
  profileSha256: 'b'.repeat(64),
  filteredPlugins: [],
}

/**
 * Build an intent pointing at the sets created for this test.
 * @param phase - half of the transaction the intent is waiting on.
 * @returns the intent.
 */
function intentOf(phase: 'judge' | 'rollback' = 'judge'): SwitchIntent {
  return { ...INTENT, phase, target, previous }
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
    const { ports, entries } = portsOf(healthy('0.2.18', target.setRoot))
    const result = await resumeIntent(intentOf(), ports)
    expect(result.decision.kind).toBe('commit')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.result).toBe('committed')
    expect(entries[0]?.releaseSetId).toBe('S2')
    expect(result.observation.imageUploadOk).toBe(true)
  })

  it('asks for the rollback without writing a terminal entry yet', async () => {
    const { ports, entries } = portsOf({ ...healthy('0.2.18', target.setRoot), imageUploadOk: false })
    const result = await resumeIntent(intentOf(), ports)
    expect(result.decision.kind).toBe('rollback')
    expect(result.entry).toBeNull()
    expect(entries).toEqual([])
    expect(result.observation.imageUploadOk).toBe(false)
  })

  it('judges the rollback against the previous set root once the intent says so', async () => {
    const { ports, entries } = portsOf(healthy('0.2.16', previous.setRoot))
    const result = await resumeIntent(intentOf('rollback'), ports)
    expect(result.decision.kind).toBe('commit')
    expect(entries[0]?.result).toBe('rolled-back')
    expect(entries[0]?.rollbackTo).toBe('S1')
  })

  it('fails a rollback that runs from the wrong directory', async () => {
    const { ports, entries } = portsOf(healthy('0.2.18', target.setRoot))
    const result = await resumeIntent(intentOf('rollback'), ports)
    expect(result.decision.kind).toBe('failed')
    expect(entries[0]?.result).toBe('failed')
  })

  it('fails a set whose descriptor cannot be read instead of comparing it with itself', async () => {
    const { ports, entries } = portsOf(healthy('0.2.18', target.setRoot))
    const result = await resumeIntent({ ...intentOf(), target: { id: 'S2', setRoot: join(root, 'missing') } }, ports)
    expect(result.decision.kind).toBe('rollback')
    expect(entries).toEqual([])
  })

  it('fails a first switch with no previous set instead of looping', async () => {
    const { ports, entries } = portsOf({ ...healthy('0.2.18', target.setRoot), requiredPluginsActive: false })
    const result = await resumeIntent({ ...intentOf(), previous: null }, ports)
    expect(result.decision.kind).toBe('failed')
    expect(entries).toHaveLength(1)
  })
})
