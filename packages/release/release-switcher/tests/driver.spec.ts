import { describe, expect, it } from 'vitest'
import type { LedgerEntry } from '@deepseek-ai/dsh-release-ledger'
import type { SwitchIntent } from '../src/intent.ts'
import { applySwitch, type DriverPorts } from '../src/driver.ts'

/** An intent moving from s1 to s2. */
const INTENT: SwitchIntent = {
  schemaVersion: 1,
  phase: 'judge',
  device: 'home',
  actor: 'ui',
  target: { id: '0.2.18-aaaaaaaa-11111111', setRoot: '/sets/s2' },
  previous: { id: '0.2.16-bbbbbbbb-22222222', setRoot: '/sets/s1' },
  requestedAt: '2026-12-01T10:00:00.000Z',
  targetVersion: '0.2.18',
  logPath: null,
  manifestSha256: 'd'.repeat(64),
  profileSha256: 'b'.repeat(64),
  filteredPlugins: ['@deepseek-ai/dsh-client-ui-craft'],
}

/**
 * Build ports that record every effect they were asked for.
 * @param failures - effects that throw, by name.
 * @returns the ports, the recorded calls, and the appended entries.
 */
function portsOf(failures: readonly ('activate' | 'restart')[] = []): {
  ports: DriverPorts
  calls: string[]
  entries: LedgerEntry[]
  logged: string[]
} {
  const calls: string[] = []
  const entries: LedgerEntry[] = []
  const logged: string[] = []
  const refuse = (name: 'activate' | 'restart'): void => {
    if (failures.includes(name)) throw new Error(`${name} said no`)
  }
  return {
    calls,
    entries,
    logged,
    ports: {
      activate: async (target) => {
        calls.push(`activate ${target.id}`)
        refuse('activate')
      },
      restart: async () => {
        calls.push('restart')
        refuse('restart')
      },
      append: async (entry) => { entries.push(entry) },
      clear: async () => { calls.push('clear') },
      now: () => new Date('2026-12-01T10:00:05.000Z'),
      log: (message) => { logged.push(message) },
    },
  }
}

describe('applySwitch', () => {
  it('pins the unit before restarting, and writes no outcome when it restarts', async () => {
    const { ports, calls, entries } = portsOf()
    expect(await applySwitch(INTENT, ports)).toEqual({ kind: 'applied' })
    expect(calls).toEqual([`activate ${INTENT.target.id}`, 'restart'])
    expect(entries).toEqual([])
  })

  it('records a refused activation instead of restarting into an unpinned unit', async () => {
    const { ports, calls, entries, logged } = portsOf(['activate'])
    const result = await applySwitch(INTENT, ports)
    expect(result.kind).toBe('refused')
    expect(calls).toEqual([`activate ${INTENT.target.id}`, 'clear'])
    expect(entries).toHaveLength(1)
    expect(entries[0]?.result).toBe('failed')
    expect(entries[0]?.releaseSetId).toBe(INTENT.target.id)
    expect(entries[0]?.rollbackTo).toBeNull()
    expect(entries[0]?.healthGate.imageUploadOk).toBe(false)
    expect(logged[0]).toContain('activation refused')
  })

  it('records a refused restart, because nothing was observed on the new set', async () => {
    const { ports, entries, logged } = portsOf(['restart'])
    const result = await applySwitch(INTENT, ports)
    expect(result.kind).toBe('refused')
    expect(entries[0]?.result).toBe('failed')
    expect(logged[0]).toContain('restart refused')
  })

  it('keeps the filtered plugin list the intent carried', async () => {
    const { ports, entries } = portsOf(['activate'])
    await applySwitch(INTENT, ports)
    expect(entries[0]?.filteredPlugins).toEqual(INTENT.filteredPlugins)
  })
})
