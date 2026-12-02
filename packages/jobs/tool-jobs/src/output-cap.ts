/**
 * Bounded persistence for producer output: one model-facing payload keeps a
 * UTF-8-safe tail and gains an explicit truncation marker that names the
 * original size, the kept size, the ceiling, and whether the dropped bytes
 * remain recoverable. The ceiling counts the payload's JSON-encoded bytes —
 * the bytes a Session record actually stores, where `"`, `\\`, `\b`, `\f`,
 * `\n`, `\r`, and `\t` take two bytes and other control characters or lone
 * surrogates up to six — and covers the marker itself.
 *
 * A Session event line carries two budgets with different owners: this
 * module's payload ceiling applies to the output text, and the persisted job
 * snapshot's `label`/`detail` use {@link boundSnapshotField}'s fixed small
 * budget. Callers reserve the encoded metadata and the status line out of the
 * payload ceiling and add a fixed envelope allowance for the remaining event
 * fields; the line is therefore bounded by
 * `payload + reserved metadata + envelope`, never by the payload ceiling alone.
 * A producer cap smaller than the shortest marker cannot carry a readable
 * marker; callers then persist the {@link BoundedOutput} accounting as
 * structured facts instead of claiming a marker the payload does not hold.
 *
 * This module owns the mechanical question "what did one persisted payload
 * keep?" only. Callers own the business decision of which payload is persisted
 * (a completion notice's held read, a `job_output` collection retry, a tool
 * result) and whether an advertised complete-stream file exists.
 * @module @deepseek-ai/dsh-tool-jobs/output-cap
 */

import { encodeJsonBytes, encodedTail } from '@deepseek-ai/dsh-jobs'

export {
  SNAPSHOT_FIELD_BUDGET_BYTES,
  boundSnapshotField,
  encodeJsonBytes,
  encodedTail,
  type BoundedSnapshotField,
} from '@deepseek-ai/dsh-jobs'

/**
 * Default ceiling for one persisted job-output payload, in UTF-8 bytes
 * (1 MiB). A producer's own `outputLimitBytes` wins only when it is smaller;
 * a larger producer cap is clamped because this ceiling protects the Session.
 */
export const DEFAULT_OUTPUT_LIMIT_BYTES = 1_048_576

/**
 * Allowance for the fixed fields one capped payload adds to a Session event
 * line (event type, ids, call id, timestamps) once the output text and the
 * snapshot metadata are bounded. It is a reserve, not a proof: an event line
 * is bounded by `payload ceiling + encoded snapshot/status reserve + this
 * allowance`, and callers that need an absolute figure measure
 * `JSON.stringify(event)` on the persisted record.
 */
export const EVENT_ENVELOPE_OVERHEAD_BYTES = 4_096

/** Complete-stream files an advertised read still keeps, named by the marker. */
export interface OutputRecovery {
  /** Host paths of files holding the complete stream, in source order. */
  readonly spillPaths?: readonly string[]
}

/** One payload after bounding, with the marker folded into {@link text}. */
export interface BoundedOutput {
  /** The persisted text, marker included, at most `limitBytes` encoded bytes. */
  readonly text: string
  /** Whether any byte of the original text was omitted. */
  readonly truncated: boolean
  /** UTF-8 bytes of the original text, carried forward across a second pass. */
  readonly originalBytes: number
  /** UTF-8 bytes of the retained tail, excluding the marker. */
  readonly keptBytes: number
  /** UTF-8 bytes omitted from the original text. */
  readonly omittedBytes: number
  /** Ceiling applied to the persisted payload, marker included. */
  readonly limitBytes: number
  /** Complete-stream files named by the marker, when the caller advertised them. */
  readonly spillPaths?: readonly string[]
}

/** Prefix of every marker this module writes. */
const MARKER_PREFIX = '[output truncated:'

/**
 * The marker grammar this module writes: a total byte count and either a
 * detail clause (`,`) or the closing bracket (`]`). Only text matching it is
 * stripped, so a producer's own first line that merely resembles a marker is
 * preserved.
 */
const MARKER_GRAMMAR = /^\[output truncated: (\d+) bytes total[,\]]/u

const encoder = new TextEncoder()

/** Exact UTF-8 length of `text`. */
function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

/**
 * Assert one ceiling is a positive safe integer. Config load rejects the same
 * values; this guard keeps a direct caller from bypassing that boundary.
 * @param limit - candidate ceiling in bytes.
 * @param label - field name used by the error message.
 * @returns the validated ceiling.
 */
export function assertOutputLimit(limit: number, label = 'defaultOutputLimitBytes'): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error(`${label} must be a positive safe integer of UTF-8 bytes, got ${JSON.stringify(limit)}`)
  }
  return limit
}

/**
 * Resolve the ceiling for one payload: a producer's smaller cap wins, a larger
 * producer cap is clamped by the deployment ceiling, and an absent producer
 * cap uses the deployment ceiling.
 * @param producerLimit - producer's own `outputLimitBytes`, when set.
 * @param defaultLimit - configured deployment ceiling; must be a positive safe integer.
 * @returns the effective ceiling in UTF-8 bytes.
 */
export function resolveOutputLimit(producerLimit: number | undefined, defaultLimit: number): number {
  const ceiling = assertOutputLimit(defaultLimit)
  if (producerLimit === undefined) return ceiling
  const producer = assertOutputLimit(producerLimit, 'producer outputLimitBytes')
  return Math.min(producer, ceiling)
}

/**
 * Clip one path to a readable prefix without splitting a surrogate pair.
 * @param path - advertised complete-stream file.
 * @returns at most 200 code points, with an ellipsis when clipped.
 */
function clipPath(path: string): string {
  const points = Array.from(path)
  return points.length > 200 ? `${points.slice(0, 200).join('')}…` : path
}

/**
 * The advertised spill files as one marker clause, bounded in size so a long
 * path list cannot consume the payload budget it is meant to describe.
 * @param spillPaths - complete-stream files, when any source keeps one.
 * @returns the clause naming at most the first two paths, or the honest
 *   "not retrievable" clause when the read advertised none.
 */
function recoveryClause(spillPaths: readonly string[] | undefined): string {
  const paths = (spillPaths ?? []).filter(path => path.length > 0)
  if (paths.length === 0) return 'the omitted bytes are not retrievable from this read'
  const shown = paths.slice(0, 2).map(clipPath)
  const more = paths.length > shown.length ? ` (+${paths.length - shown.length} more)` : ''
  return `full stream: ${shown.join(', ')}${more}`
}

/** One marker ready to prepend: its exact text and byte length. */
interface MarkerVariant {
  readonly text: string
  readonly bytes: number
}

/**
 * Build the marker variants from most to least descriptive so a small ceiling
 * still gets an explicit marker.
 * @param originalBytes - UTF-8 bytes of the original payload.
 * @param keptBytes - UTF-8 bytes of the retained tail.
 * @param limitBytes - effective ceiling, marker included.
 * @param clause - recall clause describing the omitted bytes.
 * @returns marker variants in preference order, each with exact byte length.
 */
function markerVariants(
  originalBytes: number,
  keptBytes: number,
  limitBytes: number,
  clause: string,
): readonly MarkerVariant[] {
  const texts = [
    `${MARKER_PREFIX} ${originalBytes} bytes total, kept the last ${keptBytes} bytes (cap ${limitBytes} bytes); ${clause}]\n`,
    `${MARKER_PREFIX} ${originalBytes} bytes total, kept ${keptBytes} bytes; ${clause}]\n`,
    `${MARKER_PREFIX} ${originalBytes} bytes total]\n`,
  ]
  // The marker is measured in JSON-encoded bytes as well: its trailing newline
  // escapes to two bytes, and the ceiling counts encoded bytes everywhere.
  return texts.map(text => ({ text, bytes: encodeJsonBytes(text) }))
}

/** A leading marker this module wrote, with the facts it must carry forward. */
interface PriorMarker {
  /** The original payload's byte count as the earlier pass reported it. */
  readonly originalBytes: number
  /** The recall clause the earlier pass reported, when it had one. */
  readonly clause?: string
  /** The payload after the marker line. */
  readonly body: string
}

/**
 * Read a marker this module wrote at the start of `text`. Only a line matching
 * the full grammar is treated as ours; a producer's own text is preserved.
 * @param text - payload that may begin with a marker line.
 * @returns the earlier pass's facts, or undefined when no marker is present.
 */
function priorMarker(text: string): PriorMarker | undefined {
  const newline = text.indexOf('\n')
  const line = newline === -1 ? text : text.slice(0, newline)
  const match = MARKER_GRAMMAR.exec(line)
  if (match === null) return undefined
  const originalBytes = Number(match[1])
  if (!Number.isSafeInteger(originalBytes) || originalBytes <= 0) return undefined
  const clauseStart = line.indexOf('; ')
  const clause = clauseStart === -1
    ? undefined
    : line.slice(clauseStart + 2, line.endsWith(']') ? -1 : undefined)
  return { originalBytes, ...clause === undefined ? {} : { clause }, body: newline === -1 ? '' : text.slice(newline + 1) }
}

/**
 * Bound one payload to a ceiling, keeping the tail and prefixing an explicit
 * marker. Under the ceiling the text is returned unchanged. A payload that
 * already carries this module's marker keeps its reported total and recall
 * clause across a second pass, so re-bounding never understates the original
 * size or forgets where the complete stream lives. The result always satisfies
 * `encodeJsonBytes(text) <= limit`, and an already-bounded payload under the
 * same or a larger ceiling is not re-truncated: bounding is idempotent.
 * @param text - the payload about to be persisted.
 * @param limit - effective ceiling in JSON-encoded bytes, marker included; a positive safe integer.
 * @param recovery - complete-stream files the read advertised, when any.
 * @returns the bounded payload and its accounting.
 */
export function boundPersistedOutput(
  text: string,
  limit: number,
  recovery?: OutputRecovery,
): BoundedOutput {
  const ceiling = assertOutputLimit(limit, 'output limit')
  const spillPaths = recovery?.spillPaths?.filter(path => path.length > 0)
  const advertise = spillPaths !== undefined && spillPaths.length > 0
  const base = (truncated: boolean, keptBytes: number, originalBytes: number, body: string): BoundedOutput => ({
    text: body,
    truncated,
    originalBytes,
    keptBytes,
    omittedBytes: originalBytes - keptBytes,
    limitBytes: ceiling,
    ...advertise ? { spillPaths } : {},
  })
  const rawBytes = utf8Bytes(text)
  if (encodeJsonBytes(text) <= ceiling) return base(false, rawBytes, rawBytes, text)
  const prior = priorMarker(text)
  const body = prior?.body ?? text
  const totalBytes = Math.max(prior?.originalBytes ?? 0, utf8Bytes(body))
  const clause = advertise ? recoveryClause(spillPaths) : prior?.clause ?? recoveryClause(undefined)
  // Reserve the most descriptive marker, then shrink the tail by the marker's
  // actual size and refresh the marker until its digits stop changing. The
  // counts only lose digits as the tail shrinks, so a few passes settle. The
  // retained tail is measured in JSON-encoded bytes, so quote- and
  // control-character payloads cannot expand past the ceiling.
  // Try marker variants from most to least descriptive; each attempt keeps
  // the longest tail that fits beside that marker's exact size and settles in
  // a few monotone passes, so a digit-count boundary can never starve the
  // marker or the tail.
  const attempt = (preferred: number): { text: string; keptBytes: number } | undefined => {
    let budget = Math.max(0, ceiling - (markerVariants(totalBytes, ceiling, ceiling, clause)[preferred] as MarkerVariant).bytes)
    for (let pass = 0; pass < 3; pass += 1) {
      const kept = encodedTail(body, budget)
      const keptBytes = utf8Bytes(kept)
      const variant = markerVariants(totalBytes, keptBytes, ceiling, clause)[preferred] as MarkerVariant
      const text = `${variant.text}${kept}`
      if (encodeJsonBytes(text) <= ceiling) return { text, keptBytes }
      const next = Math.max(0, ceiling - encodeJsonBytes(variant.text))
      if (next === budget) return undefined
      budget = next
    }
    return undefined
  }
  for (const preferred of [0, 1, 2]) {
    const attemptResult = attempt(preferred)
    if (attemptResult !== undefined) return base(true, attemptResult.keptBytes, totalBytes, attemptResult.text)
  }
  // A ceiling too small for even the shortest marker degrades to a bare tail
  // cut: the caller chose a cap below any explicit marker, and the payload
  // still respects it rather than exceeding the ceiling to describe itself.
  // The caller persists the accounting as structured facts.
  const kept = encodedTail(body, ceiling)
  const keptBytes = utf8Bytes(kept)
  return base(true, keptBytes, totalBytes, kept)
}
