/** What a panel shows about the sets on one device. @module @deepseek-ai/dsh-release-ledger/status */

import type { Inventory } from './inventory.ts'
import type { LedgerContents } from './ledger.ts'
import { currentSet, effectiveSet, previousSet } from './ledger.ts'

/** One set as the panel lists it. */
export interface SetListing {
  /** Set identity. */
  readonly id: string
  /** Product version the set carries. */
  readonly version: string
  /** When this device last committed a switch to it, or `null` if it never did. */
  readonly verifiedAt: string | null
  /** Whether the device is running it now. */
  readonly current: boolean
}

/** One device's release position. */
export interface ReleaseStatus {
  /** Set the device runs now, or `null` before the first switch. */
  readonly current: string | null
  /** Set a one-step rollback would return to, or `null` when there is none. */
  readonly previous: string | null
  /** Every set on disk, in the order the panel lists them. */
  readonly sets: readonly SetListing[]
  /** Directories that were present but are not usable sets. */
  readonly rejected: readonly { readonly directory: string; readonly reason: string }[]
  /** Ledger lines the reader could not parse, so a damaged history is visible. */
  readonly corruptLedgerLines: readonly number[]
}

/**
 * Assemble the status a panel renders.
 *
 * The current and previous positions come from the ledger rather than from the
 * directories present, because a set can be on disk and never have been run.
 * A set is listed as verified only when a committed entry names it, so the
 * panel never claims a device has tried something it has not.
 * @param inventory - sets discovered on the device.
 * @param ledger - the device's switch history.
 * @returns the position and the listings.
 */
export function releaseStatus(inventory: Inventory, ledger: LedgerContents): ReleaseStatus {
  const current = currentSet(ledger.entries)
  const previous = previousSet(ledger.entries)
  const verifiedAt = new Map<string, string>()
  for (const entry of ledger.entries) {
    if (entry.result !== 'committed') continue
    const set = effectiveSet(entry)
    if (set === null) continue
    const seen = verifiedAt.get(set)
    if (seen === undefined || entry.ts > seen) verifiedAt.set(set, entry.ts)
  }
  const sets = [...inventory.sets]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(set => ({
      id: set.id,
      version: set.version,
      verifiedAt: verifiedAt.get(set.id) ?? null,
      current: set.id === current,
    }))
  return {
    current,
    previous,
    sets,
    rejected: inventory.rejected.map(entry => ({ directory: entry.directory, reason: entry.reason })),
    corruptLedgerLines: ledger.corruptLines,
  }
}
