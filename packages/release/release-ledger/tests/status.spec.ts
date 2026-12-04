import { describe, expect, it } from 'vitest'
import type { Inventory } from '../src/inventory.ts'
import type { LedgerContents } from '../src/ledger.ts'
import { releaseStatus } from '../src/status.ts'
import type { HealthGateObservation, LedgerEntry, ReleaseSet } from '../src/types.ts'

/** A gate observation that passes. */
const HEALTHY: HealthGateObservation = {
  version: '0.2.18',
  localPort401: true,
  processPath: '/sets/b/dsh-launch',
  requiredPluginsActive: true,
  imageUploadOk: true,
  clientBundlesOk: true,
}

/**
 * Build a set with a chosen identity.
 * @param id - release-set id.
 * @param version - product version.
 * @returns the set.
 */
function setOf(id: string, version = '0.2.18'): ReleaseSet {
  return { id, version, sourceCommit: 'a'.repeat(40), manifestSha256: 'd'.repeat(64), profileSha256: 'b'.repeat(64), plugins: [] }
}

/**
 * Build a ledger entry.
 * @param overrides - fields to replace.
 * @returns the entry.
 */
function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    ts: '2026-12-01T10:00:00.000Z',
    device: 'home',
    releaseSetId: 'B',
    fromReleaseSetId: null,
    actor: 'ui',
    manifestSha256: 'd'.repeat(64),
    profileSha256: 'b'.repeat(64),
    filteredPlugins: [],
    healthGate: HEALTHY,
    result: 'committed',
    rollbackTo: null,
    durationMs: 1000,
    logPath: null,
    ...overrides,
  }
}

/**
 * Build an inventory.
 * @param sets - sets on disk.
 * @param rejected - unusable directories.
 * @returns the inventory.
 */
function inventoryOf(sets: ReleaseSet[], rejected: Inventory['rejected'] = []): Inventory {
  return { sets, rejected }
}

/**
 * Build ledger contents.
 * @param entries - entries oldest first.
 * @param corruptLines - unparsable line numbers.
 * @returns the contents.
 */
function ledgerOf(entries: LedgerEntry[], corruptLines: number[] = []): LedgerContents {
  return { entries, corruptLines }
}

describe('releaseStatus', () => {
  it('reports no position and no listings on a device that never switched', () => {
    expect(releaseStatus(inventoryOf([]), ledgerOf([]))).toEqual({
      current: null,
      previous: null,
      sets: [],
      rejected: [],
      corruptLedgerLines: [],
    })
  })

  it('marks the running set and lists the others as not current', () => {
    const status = releaseStatus(inventoryOf([setOf('A'), setOf('B')]), ledgerOf([entry()]))
    expect(status.current).toBe('B')
    expect(status.sets.map(item => [item.id, item.current])).toEqual([['A', false], ['B', true]])
  })

  it('lists a set on disk that was never run without a verification stamp', () => {
    const status = releaseStatus(inventoryOf([setOf('A'), setOf('B')]), ledgerOf([entry()]))
    expect(status.sets[0]).toEqual({ id: 'A', version: '0.2.18', verifiedAt: null, current: false })
  })

  it('keeps the newest verification time when a set was committed to twice', () => {
    const status = releaseStatus(inventoryOf([setOf('B')]), ledgerOf([
      entry({ ts: '2026-12-01T09:00:00.000Z' }),
      entry({ ts: '2026-12-01T11:00:00.000Z', releaseSetId: 'C', fromReleaseSetId: 'B' }),
      entry({ ts: '2026-12-01T12:00:00.000Z', releaseSetId: 'B', fromReleaseSetId: 'C' }),
    ]))
    expect(status.sets[0]?.verifiedAt).toBe('2026-12-01T12:00:00.000Z')
  })

  it('does not stamp a set a failed attempt merely targeted', () => {
    const status = releaseStatus(inventoryOf([setOf('B')]), ledgerOf([
      entry({ result: 'failed', releaseSetId: 'B', fromReleaseSetId: 'A' }),
    ]))
    expect(status.sets[0]?.verifiedAt).toBeNull()
    expect(status.current).toBe('A')
  })

  it('surfaces rejected directories and damaged ledger lines instead of hiding them', () => {
    const status = releaseStatus(
      inventoryOf([], [{ directory: '/sets/broken', reason: 'descriptor has no version' }]),
      ledgerOf([entry()], [7]),
    )
    expect(status.rejected).toEqual([{ directory: '/sets/broken', reason: 'descriptor has no version' }])
    expect(status.corruptLedgerLines).toEqual([7])
  })

  it('orders listings by identity so two devices render the same list', () => {
    const status = releaseStatus(inventoryOf([setOf('C'), setOf('A'), setOf('B')]), ledgerOf([]))
    expect(status.sets.map(item => item.id)).toEqual(['A', 'B', 'C'])
  })
})
