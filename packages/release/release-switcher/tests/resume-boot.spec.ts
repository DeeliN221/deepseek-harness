import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex, type HealthGateObservation, type LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import type { SwitchIntent } from '../src/intent.ts'
import { resumeOnStartup, type ResumeBootPorts } from '../src/resume-boot.ts'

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
  root = await mkdtemp(join(tmpdir(), 'dsh-resume-boot-'))
  target = { id: '0.2.18-aaaaaaaa-11111111', setRoot: join(root, 's2') }
  previous = { id: '0.2.16-bbbbbbbb-22222222', setRoot: join(root, 's1') }
  await writeSet(target.setRoot, '0.2.18')
  await writeSet(previous.setRoot, '0.2.16')
})

/**
 * Build an intent moving from the previous set to the target set.
 * @param phase - half of the transaction the intent is waiting on.
 * @returns the intent.
 */
function intentOf(phase: 'judge' | 'rollback' = 'judge'): SwitchIntent {
  return {
    schemaVersion: 1,
    phase,
    device: 'home',
    actor: 'ui',
    target,
    previous,
    requestedAt: '2026-12-01T10:00:00.000Z',
    targetVersion: '0.2.18',
    logPath: null,
    manifestSha256: 'd'.repeat(64),
    profileSha256: 'b'.repeat(64),
    filteredPlugins: [],
  }
}

/**
 * An observation of a set that came up healthy.
 * @param version - the version that set reports.
 * @param setRoot - the set directory the process was launched from.
 * @returns the observation.
 */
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

/**
 * An observation of a set that did not come up.
 * @param setRoot - directory the process claims to run from.
 * @returns the observation.
 */
function broken(setRoot: string): HealthGateObservation {
  return {
    version: '',
    localPort401: false,
    processPath: setRoot,
    requiredPluginsActive: false,
    imageUploadOk: false,
    clientBundlesOk: false,
  }
}

/**
 * Build ports that record every effect they were asked for.
 * @param observation - what the probe reports.
 * @returns the ports, the appended entries, the written intents, and the logged lines.
 */
function portsOf(observation: HealthGateObservation): {
  ports: ResumeBootPorts
  entries: LedgerEntry[]
  written: SwitchIntent[]
  cleared: () => number
  calls: string[]
  logged: string[]
} {
  const entries: LedgerEntry[] = []
  const written: SwitchIntent[] = []
  const calls: string[] = []
  const logged: string[] = []
  let clears = 0
  return {
    entries,
    written,
    calls,
    logged,
    cleared: () => clears,
    ports: {
      probe: async () => observation,
      activate: async (set) => { calls.push(`activate ${set.id}`) },
      restart: async () => { calls.push('restart') },
      append: async (entry) => { entries.push(entry) },
      writeIntent: async (intent) => { written.push(intent) },
      clearIntent: async () => { clears += 1 },
      pinnedTo: async () => true,
      log: (message) => { logged.push(message) },
    },
  }
}

describe('resumeOnStartup', () => {
  it('does nothing on a start that inherited no switch', async () => {
    const { ports, entries, cleared } = portsOf(healthy('0.2.18', target.setRoot))
    expect(await resumeOnStartup(null, ports)).toEqual({ kind: 'idle' })
    expect(entries).toEqual([])
    expect(cleared()).toBe(0)
  })

  it('commits a target that came up healthy and clears the intent', async () => {
    const { ports, entries, cleared, logged } = portsOf(healthy('0.2.18', target.setRoot))
    const outcome = await resumeOnStartup(intentOf(), ports)
    expect(outcome.kind).toBe('committed')
    expect(entries[0]?.result).toBe('committed')
    expect(cleared()).toBe(1)
    expect(logged[0]).toContain('committed')
  })

  it('judges the running set, not the intent target, when a rollback is being decided', async () => {
    const { ports, entries } = portsOf(healthy('0.2.16', previous.setRoot))
    const outcome = await resumeOnStartup(intentOf('rollback'), ports)
    expect(outcome.kind).toBe('committed')
    expect(entries[0]?.result).toBe('rolled-back')
    expect(entries[0]?.rollbackTo).toBe(previous.id)
  })

  it('records the target failure before it writes the rollback intent and restarts', async () => {
    const { ports, written, entries, cleared, calls } = portsOf(broken(target.setRoot))
    const outcome = await resumeOnStartup(intentOf(), ports)
    expect(outcome.kind).toBe('rolling-back')
    expect(entries).toHaveLength(1)
    expect(entries[0]?.result).toBe('failed')
    expect(entries[0]?.releaseSetId).toBe(target.id)
    expect(entries[0]?.healthGate.imageUploadOk).toBe(false)
    expect(written[0]?.phase).toBe('rollback')
    expect(calls).toEqual([`activate ${previous.id}`, 'restart'])
    expect(cleared()).toBe(0)
  })

  it('pins the unit at the intent before judging a host that came up from somewhere else', async () => {
    const { ports, entries, calls, cleared } = portsOf(healthy('0.2.18', target.setRoot))
    const outcome = await resumeOnStartup(intentOf(), { ...ports, pinnedTo: async () => false })
    expect(outcome.kind).toBe('reapplying')
    expect(calls).toEqual([`activate ${target.id}`, 'restart'])
    expect(entries).toEqual([])
    expect(cleared()).toBe(0)
  })

  it('records a failure with nowhere to return to instead of restarting in a loop', async () => {
    const intent = { ...intentOf(), previous: null }
    const { ports, entries, cleared, calls } = portsOf(broken(target.setRoot))
    const outcome = await resumeOnStartup(intent, ports)
    expect(outcome.kind).toBe('failed')
    expect(entries[0]?.result).toBe('failed')
    expect(calls).toEqual([])
    expect(cleared()).toBe(1)
  })
})
