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
function portsOf(failures: readonly ('activate' | 'restart' | 'undo')[] = []): {
  ports: DriverPorts
  calls: string[]
  entries: LedgerEntry[]
  logged: string[]
  written: SwitchIntent[]
} {
  const calls: string[] = []
  const entries: LedgerEntry[] = []
  const logged: string[] = []
  const written: SwitchIntent[] = []
  const refuse = (name: 'activate' | 'restart'): void => {
    if (failures.includes(name)) throw new Error(`${name} said no`)
  }
  return {
    calls,
    entries,
    logged,
    written,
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
      undo: async () => {
        calls.push('undo')
        if (failures.includes('undo')) throw new Error('unit could not be put back')
      },
      writeIntent: async (intent) => { written.push(intent) },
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

  it('puts the unit back before recording a refused restart', async () => {
    const { ports, entries, calls, logged } = portsOf(['restart'])
    const result = await applySwitch(INTENT, ports)
    expect(result.kind).toBe('refused')
    expect(calls).toEqual([`activate ${INTENT.target.id}`, 'restart', 'undo', 'clear'])
    expect(entries[0]?.result).toBe('failed')
    expect(logged[0]).toContain('restart refused')
  })

  it('queues the rollback when the unit could not be put back after a refused restart', async () => {
    const { ports, logged, written, entries, calls } = portsOf(['restart', 'undo'])
    const result = await applySwitch(INTENT, ports)
    expect(result.kind).toBe('refused')
    expect(logged[0]).toContain('could not be put back')
    // The unit still runs the target: leave an intent so the next start points it
    // back instead of moving the device on an unrelated restart.
    expect(written[0]?.phase).toBe('rollback')
    expect(calls).not.toContain('clear')
    expect(entries[0]?.result).toBe('failed')
  })

  it('clears the intent when there is nothing to roll back to', async () => {
    const intent = { ...INTENT, previous: null }
    const { ports, written, calls } = portsOf(['restart', 'undo'])
    await applySwitch(intent, ports)
    expect(written).toEqual([])
    expect(calls).toContain('clear')
  })

  it('keeps the filtered plugin list the intent carried', async () => {
    const { ports, entries } = portsOf(['activate'])
    await applySwitch(INTENT, ports)
    expect(entries[0]?.filteredPlugins).toEqual(INTENT.filteredPlugins)
  })
})
