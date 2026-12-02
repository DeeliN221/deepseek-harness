/**
 * Bounded snapshot text for persisted job records.
 *
 * A producer's label, a kill reason, and a failed-producer detail are unbounded
 * model-influenced strings. A Session event is a required record, so an
 * arbitrarily long value there is an arbitrarily long Session line. The
 * registry keeps the producer's raw values; only the copy written into a
 * Session event or a tool result is bounded, with an explicit omission marker.
 *
 * Byte accounting uses the JSON-encoded size — the bytes the Session file
 * really stores — because `"`, `\\`, and control characters escape inside a
 * JSON string. `JSON.stringify` is the oracle; {@link encodeJsonBytes} is a
 * cheap exact counter over the same escaping rules, covered by a fuzz test
 * against the oracle.
 * @module @deepseek-ai/dsh-jobs/snapshot-text
 */

/** Fixed encoded-byte budget for one persisted snapshot text field. */
export const SNAPSHOT_FIELD_BUDGET_BYTES = 256

/** One bounded snapshot text field and the facts about what it dropped. */
export interface BoundedSnapshotField {
  /** Persisted text, marker included, within the budget when the marker fits. */
  readonly text: string
  /** Whether any byte of the original value was omitted. */
  readonly truncated: boolean
  /** UTF-8 bytes of the original value. */
  readonly originalBytes: number
  /** UTF-8 bytes of the retained prefix, excluding the marker. */
  readonly keptBytes: number
  /** UTF-8 bytes omitted from the original value. */
  readonly omittedBytes: number
}

const encoder = new TextEncoder()

/**
 * Exact number of bytes one code point occupies inside a JSON string body
 * (surrounding quotes excluded). Mirrors `JSON.stringify`: `"` and `\\` take
 * two bytes, `\b`, `\f`, `\n`, `\r`, and `\t` take two, other C0 control
 * characters and lone surrogates take six (`\u00XX`), a surrogate pair takes
 * its four UTF-8 bytes, and everything else takes its UTF-8 length.
 * @param codePoint - one code point of the payload.
 * @returns its encoded byte cost inside a JSON string.
 */
function jsonCodePointBytes(codePoint: number): number {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2
  if (codePoint === 0x08 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0c || codePoint === 0x0d) return 2
  if (codePoint < 0x20) return 6
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6
  if (codePoint >= 0x10000) return 4
  if (codePoint >= 0x800) return 3
  if (codePoint >= 0x80) return 2
  return 1
}

/**
 * Exact number of bytes `text` occupies inside a JSON string on disk.
 * @param text - payload text.
 * @returns encoded byte length, quotes excluded.
 */
export function encodeJsonBytes(text: string): number {
  let total = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        total += 4
        index += 1
        continue
      }
    }
    total += jsonCodePointBytes(code)
  }
  return total
}

/**
 * Longest prefix of `text` whose JSON-encoded size fits `budget`, cut on a
 * code-point boundary so no UTF-8 sequence or surrogate pair is split.
 * @param text - payload text.
 * @param budget - encoded byte budget, at least 0.
 * @returns the retained prefix, possibly empty.
 */
function encodedHead(text: string, budget: number): string {
  if (budget <= 0) return ''
  let used = 0
  let end = 0
  while (end < text.length) {
    const code = text.charCodeAt(end)
    let step = 1
    let codePoint = code
    if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
      const low = text.charCodeAt(end + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = (code - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000
        step = 2
      }
    }
    const cost = jsonCodePointBytes(codePoint)
    if (used + cost > budget) break
    used += cost
    end += step
  }
  return text.slice(0, end)
}

/**
 * Longest suffix of `text` whose JSON-encoded size fits `budget`, cut on a
 * code-point boundary so no UTF-8 sequence or surrogate pair is split.
 * @param text - payload text.
 * @param budget - encoded byte budget, at least 0.
 * @returns the retained suffix, possibly empty.
 */
export function encodedTail(text: string, budget: number): string {
  if (budget <= 0) return ''
  let used = 0
  let start = text.length
  while (start > 0) {
    const low = text.charCodeAt(start - 1)
    let step = 1
    let codePoint = low
    if (low >= 0xdc00 && low <= 0xdfff && start >= 2) {
      const high = text.charCodeAt(start - 2)
      if (high >= 0xd800 && high <= 0xdbff) {
        codePoint = (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000
        step = 2
      }
    }
    const cost = jsonCodePointBytes(codePoint)
    if (used + cost > budget) break
    used += cost
    start -= step
  }
  return text.slice(start)
}

/**
 * Bound one persisted snapshot text field, keeping a readable prefix and an
 * explicit omission marker. The raw registry value is never modified.
 * @param value - the raw snapshot field.
 * @param budget - encoded byte budget for this field, marker included.
 * @returns the bounded text and its accounting.
 */
export function boundSnapshotField(value: string, budget = SNAPSHOT_FIELD_BUDGET_BYTES): BoundedSnapshotField {
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error(`snapshot field budget must be a positive safe integer of JSON-encoded bytes, got ${JSON.stringify(budget)}`)
  }
  const originalBytes = encoder.encode(value).byteLength
  if (encodeJsonBytes(value) <= budget) {
    return { text: value, truncated: false, originalBytes, keptBytes: originalBytes, omittedBytes: 0 }
  }
  const marker = (omitted: number): string => ` …[truncated: ${omitted} bytes omitted]`
  let budgetLeft = Math.max(0, budget - encodeJsonBytes(marker(originalBytes)))
  let head = encodedHead(value, budgetLeft)
  for (let pass = 0; pass < 4; pass += 1) {
    const omitted = originalBytes - encoder.encode(head).byteLength
    const text = `${head}${marker(omitted)}`
    const next = Math.max(0, budget - encodeJsonBytes(marker(omitted)))
    if (next === budgetLeft) {
      if (encodeJsonBytes(text) <= budget) {
        return { text, truncated: true, originalBytes, keptBytes: encoder.encode(head).byteLength, omittedBytes: omitted }
      }
    }
    budgetLeft = next
    head = encodedHead(value, budgetLeft)
  }
  // Not even the marker fits: keep an unmarked prefix and let the caller
  // persist the accounting separately.
  const keptBytes = encoder.encode(head).byteLength
  return { text: head, truncated: true, originalBytes, keptBytes, omittedBytes: originalBytes - keptBytes }
}
