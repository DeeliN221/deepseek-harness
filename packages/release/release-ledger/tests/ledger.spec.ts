import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { appendEntry, currentSet, effectiveSet, latestFor, previousSet, readLedger } from '../src/ledger.ts'
import type { HealthGateObservation, LedgerEntry } from '../src/types.ts'

/** A gate observation that passes every judgement. */
const HEALTHY: HealthGateObservation = {
  version: '0.2.18',
  localPort401: true,
  processPath: '/home/x/.local/share/dsh/0.2.18-28c0ecb3/dsh-launch',
  requiredPluginsActive: true,
  imageUploadOk: true,
  clientBundlesOk: true,
}

/** Absolute path of the ledger under test. */
let ledgerPath: string

beforeEach(async () => {
  ledgerPath = join(await mkdtemp(join(tmpdir(), 'dsh-ledger-')), 'switch.jsonl')
})

/**
 * Build one entry, overriding only the fields a test cares about.
 * @param overrides - fields to replace on the healthy default.
 * @returns a complete ledger entry.
 */
function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return {
    ts: '2026-12-01T10:00:00.000Z',
    device: 'home',
    releaseSetId: '0.2.18-28c0ecb3-19f606a8',
    fromReleaseSetId: null,
    actor: 'ui',
    manifestSha256: 'd'.repeat(64),
    profileSha256: 'e'.repeat(64),
    filteredPlugins: [],
    healthGate: HEALTHY,
    result: 'committed',
    rollbackTo: null,
    durationMs: 4200,
    logPath: null,
    ...overrides,
  }
}

describe('readLedger', () => {
  it('treats a missing ledger as an empty history', async () => {
    expect(await readLedger(ledgerPath)).toEqual({ entries: [], corruptLines: [] })
  })

  it('round-trips an appended entry', async () => {
    const written = entry()
    await appendEntry(ledgerPath, written)
    const { entries, corruptLines } = await readLedger(ledgerPath)
    expect(corruptLines).toEqual([])
    expect(entries).toEqual([written])
  })

  it('creates parent directories and keeps entries one per line', async () => {
    const nested = join(ledgerPath, '..', 'deep', 'switch.jsonl')
    await appendEntry(nested, entry())
    await appendEntry(nested, entry({ ts: '2026-12-01T11:00:00.000Z' }))
    expect((await readFile(nested, 'utf8')).trimEnd().split('\n')).toHaveLength(2)
  })

  it('skips a damaged line by number instead of hiding the rest', async () => {
    await appendEntry(ledgerPath, entry({ ts: '2026-12-01T10:00:00.000Z' }))
    await writeFile(ledgerPath, `${await readFile(ledgerPath, 'utf8')}{"ts":\n`, 'utf8')
    await appendEntry(ledgerPath, entry({ ts: '2026-12-01T12:00:00.000Z' }))
    const { entries, corruptLines } = await readLedger(ledgerPath)
    expect(corruptLines).toEqual([2])
    expect(entries.map(item => item.ts)).toEqual(['2026-12-01T10:00:00.000Z', '2026-12-01T12:00:00.000Z'])
  })

  it('skips a well-formed line that is not an entry', async () => {
    await writeFile(ledgerPath, '{"ts":"2026-12-01T10:00:00.000Z"}\n', 'utf8')
    expect((await readLedger(ledgerPath)).corruptLines).toEqual([1])
  })
})

describe('effectiveSet', () => {
  it('derives where the device sits from each outcome', () => {
    expect(effectiveSet(entry({ result: 'committed', releaseSetId: 'A' }))).toBe('A')
    expect(effectiveSet(entry({ result: 'failed', releaseSetId: 'B', fromReleaseSetId: 'A' }))).toBe('A')
    expect(effectiveSet(entry({ result: 'rolled-back', releaseSetId: 'B', fromReleaseSetId: 'A', rollbackTo: 'A' }))).toBe('A')
  })

  it('falls back to the origin when a rollback names no target', () => {
    expect(effectiveSet(entry({ result: 'rolled-back', fromReleaseSetId: null, rollbackTo: null }))).toBeNull()
  })
})

describe('currentSet and previousSet', () => {
  it('reports nothing before the first switch', async () => {
    expect(currentSet([])).toBeNull()
    expect(previousSet([])).toBeNull()
  })

  it('names one earlier set after a single switch', () => {
    const entries = [entry({ releaseSetId: 'A' })]
    expect(currentSet(entries)).toBe('A')
    expect(previousSet(entries)).toBeNull()
  })

  it('rolls back to the verified set after a failed switch, ignoring the failed target', () => {
    const entries = [
      entry({ ts: '2026-12-01T10:00:00.000Z', releaseSetId: 'A' }),
      entry({ ts: '2026-12-01T11:00:00.000Z', releaseSetId: 'B', fromReleaseSetId: 'A', result: 'failed' }),
    ]
    expect(currentSet(entries)).toBe('A')
    expect(previousSet(entries)).toBeNull()
  })

  it('keeps exactly one step back across two consecutive failures', () => {
    const entries = [
      entry({ releaseSetId: 'A' }),
      entry({ releaseSetId: 'B', fromReleaseSetId: 'A', result: 'failed' }),
      entry({ releaseSetId: 'C', fromReleaseSetId: 'A', result: 'failed' }),
    ]
    expect(currentSet(entries)).toBe('A')
    expect(previousSet(entries)).toBeNull()
  })

  it('points the rollback at the last verified predecessor after an upgrade', () => {
    const entries = [
      entry({ releaseSetId: 'A' }),
      entry({ releaseSetId: 'B', fromReleaseSetId: 'A' }),
    ]
    expect(currentSet(entries)).toBe('B')
    expect(previousSet(entries)).toBe('A')
  })

  it('follows the rollback back to the earlier set', () => {
    const entries = [
      entry({ releaseSetId: 'A' }),
      entry({ releaseSetId: 'B', fromReleaseSetId: 'A' }),
      entry({
        actor: 'auto-rollback',
        releaseSetId: 'B',
        fromReleaseSetId: 'B',
        rollbackTo: 'A',
        result: 'rolled-back',
        healthGate: { ...HEALTHY, version: '0.2.19', imageUploadOk: false },
      }),
    ]
    expect(currentSet(entries)).toBe('A')
    expect(previousSet(entries)).toBe('B')
  })
})

describe('latestFor', () => {
  it('finds the newest entry for one device and ignores the others', () => {
    const entries = [
      entry({ ts: '2026-12-01T10:00:00.000Z', device: 'home' }),
      entry({ ts: '2026-12-01T11:00:00.000Z', device: 'work' }),
      entry({ ts: '2026-12-01T12:00:00.000Z', device: 'home' }),
    ]
    expect(latestFor(entries, 'home')?.ts).toBe('2026-12-01T12:00:00.000Z')
    expect(latestFor(entries, 'work')?.ts).toBe('2026-12-01T11:00:00.000Z')
    expect(latestFor(entries, 'mac')).toBeNull()
  })
})
