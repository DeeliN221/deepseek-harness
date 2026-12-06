/** The append-only switch ledger the version panel reads. @module @deepseek-ai/dsh-release-ledger/ledger */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { LedgerEntry } from './types.ts'

/** Result of reading a ledger file back. */
export interface LedgerContents {
  /** Parsed entries, oldest first. */
  readonly entries: readonly LedgerEntry[]
  /** 1-based line numbers the reader skipped because they were not valid entries. */
  readonly corruptLines: readonly number[]
}

/**
 * Validate one parsed line without trusting the file.
 * @param value - parsed JSON from a ledger line.
 * @returns the entry, or `undefined` when a required field is missing.
 */
function asEntry(value: unknown): LedgerEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const entry = value as Partial<LedgerEntry>
  if (typeof entry.ts !== 'string' || entry.ts === '') return undefined
  if (typeof entry.device !== 'string' || entry.device === '') return undefined
  if (typeof entry.releaseSetId !== 'string' || entry.releaseSetId === '') return undefined
  if (entry.result !== 'committed' && entry.result !== 'rolled-back' && entry.result !== 'failed') return undefined
  const healthGate: unknown = entry.healthGate
  if (typeof healthGate !== 'object' || healthGate === null) return undefined
  return entry as LedgerEntry
}

/**
 * Append one entry and flush it to disk before returning.
 *
 * The ledger is the only record of what a device ran and when, so a switch that
 * is interrupted mid-write must leave the previous line intact rather than a
 * truncated file: each entry is a single line written with one append.
 * @param path - absolute ledger path; parent directories are created.
 * @param entry - the entry to append.
 */
export async function appendEntry(path: string, entry: LedgerEntry): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, `${JSON.stringify(entry)}\n`, 'utf8')
}

/**
 * Read a ledger, keeping valid entries and reporting unreadable lines.
 *
 * A missing ledger is an empty ledger: a device that has never switched still
 * has to render a panel. A damaged line is skipped by line number rather than
 * failing the read, so one bad write cannot hide the rest of the history.
 * @param path - absolute ledger path.
 * @returns parsed entries oldest first, plus the line numbers skipped.
 */
export async function readLedger(path: string): Promise<LedgerContents> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], corruptLines: [] }
    throw error
  }
  const entries: LedgerEntry[] = []
  const corruptLines: number[] = []
  const lines = text.split('\n')
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      corruptLines.push(index + 1)
      continue
    }
    const entry = asEntry(parsed)
    if (entry === undefined) {
      corruptLines.push(index + 1)
      continue
    }
    entries.push(entry)
  }
  return { entries, corruptLines }
}

/**
 * The set a device is left running after one entry.
 *
 * A committed switch lands on its target; a failure leaves the device where it
 * was; a rollback lands on the set it rolled back to. Reading it this way means
 * the current state is derived from history instead of stored separately, so the
 * two cannot disagree.
 * @param entry - one ledger entry.
 * @returns the release-set id the device runs afterwards, if the entry knows one.
 */
export function effectiveSet(entry: LedgerEntry): string | null {
  if (entry.result === 'committed') return entry.releaseSetId
  if (entry.result === 'rolled-back') return entry.rollbackTo ?? entry.fromReleaseSetId
  return entry.fromReleaseSetId
}

/**
 * Distinct sets the device has run, oldest first.
 * @param entries - ledger entries oldest first.
 * @returns the sequence with consecutive duplicates collapsed.
 */
function trailOf(entries: readonly LedgerEntry[]): readonly string[] {
  const trail: string[] = []
  for (const entry of entries) {
    const set = effectiveSet(entry)
    if (set === null) continue
    if (trail[trail.length - 1] === set) continue
    trail.push(set)
  }
  return trail
}

/**
 * The set the device runs now, according to its ledger.
 * @param entries - ledger entries oldest first.
 * @returns the current release-set id, or `null` when no entry names one.
 */
export function currentSet(entries: readonly LedgerEntry[]): string | null {
  const trail = trailOf(entries)
  return trail[trail.length - 1] ?? null
}

/**
 * The set a one-step rollback would return to.
 *
 * This is what the panel's single rollback button targets, which is why it is
 * derived from the trail rather than from "the previous line": a device that
 * failed twice in a row still has exactly one earlier verified set to return to.
 * @param entries - ledger entries oldest first.
 * @returns the previous release-set id, or `null` when the device has no earlier set.
 */
export function previousSet(entries: readonly LedgerEntry[]): string | null {
  const trail = trailOf(entries)
  return trail.length < 2 ? null : (trail[trail.length - 2] as string)
}

/**
 * The latest entry that names a known outcome for one device.
 * @param entries - ledger entries oldest first.
 * @param device - device id to filter by.
 * @returns the newest matching entry, or `null`.
 */
export function latestFor(entries: readonly LedgerEntry[], device: string): LedgerEntry | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as LedgerEntry
    if (entry.device === device) return entry
  }
  return null
}
