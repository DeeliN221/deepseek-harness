import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OUTPUT_LIMIT_BYTES,
  EVENT_ENVELOPE_OVERHEAD_BYTES,
  SNAPSHOT_FIELD_BUDGET_BYTES,
  assertOutputLimit,
  boundPersistedOutput,
  boundSnapshotField,
  encodeJsonBytes,
  resolveOutputLimit,
} from '../src/output-cap.ts'

const bytes = (text: string): number => new TextEncoder().encode(text).byteLength
const MARKER = '[output truncated:'

/** A deterministic payload of ASCII lines, large enough to force truncation. */
function payload(lines: number): string {
  return Array.from({ length: lines }, (_, index) => `line-${index}-${'x'.repeat(64)}\n`).join('')
}

describe('resolveOutputLimit', () => {
  it('uses the deployment ceiling when the producer sets none', () => {
    expect(resolveOutputLimit(undefined, DEFAULT_OUTPUT_LIMIT_BYTES)).toBe(DEFAULT_OUTPUT_LIMIT_BYTES)
  })

  it('keeps a smaller producer cap', () => {
    expect(resolveOutputLimit(140, DEFAULT_OUTPUT_LIMIT_BYTES)).toBe(140)
    expect(resolveOutputLimit(1, DEFAULT_OUTPUT_LIMIT_BYTES)).toBe(1)
  })

  it('clamps a larger producer cap to the deployment ceiling', () => {
    expect(resolveOutputLimit(DEFAULT_OUTPUT_LIMIT_BYTES + 1, DEFAULT_OUTPUT_LIMIT_BYTES))
      .toBe(DEFAULT_OUTPUT_LIMIT_BYTES)
    expect(resolveOutputLimit(8 * 1024 * 1024, 64 * 1024)).toBe(64 * 1024)
  })

  it('rejects zero, negative, fractional, and non-finite limits on both sides', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertOutputLimit(bad)).toThrow(/positive safe integer/)
      expect(() => resolveOutputLimit(bad, DEFAULT_OUTPUT_LIMIT_BYTES)).toThrow(/positive safe integer/)
      expect(() => resolveOutputLimit(undefined, bad)).toThrow(/positive safe integer/)
    }
  })
})

describe('boundPersistedOutput', () => {
  it('returns text at or under the ceiling unchanged', () => {
    const exact = 'a'.repeat(64)
    const under = boundPersistedOutput(exact, bytes(exact))
    expect(under.truncated).toBe(false)
    expect(under.text).toBe(exact)
    expect(under.omittedBytes).toBe(0)
    expect(under.keptBytes).toBe(bytes(exact))
    expect(boundPersistedOutput('short', 1024).text).toBe('short')
  })

  it('keeps the tail, adds one explicit marker, and never exceeds the ceiling', () => {
    const text = payload(400)
    const limit = 1024
    const result = boundPersistedOutput(text, limit)
    expect(result.truncated).toBe(true)
    expect(bytes(result.text)).toBeLessThanOrEqual(limit)
    expect(result.text.startsWith(MARKER)).toBe(true)
    expect(result.text).toContain(`${bytes(text)} bytes total`)
    expect(result.text).toContain(`cap ${limit} bytes`)
    expect(result.text).toContain('the omitted bytes are not retrievable from this read')
    expect(result.keptBytes).toBe(bytes(result.text) - bytes(result.text.slice(0, result.text.indexOf('\n') + 1)))
    // The retained body is the payload's tail, not its head.
    const body = result.text.slice(result.text.indexOf('\n') + 1)
    expect(text.endsWith(body)).toBe(true)
    expect(result.omittedBytes).toBe(bytes(text) - result.keptBytes)
  })

  it('names advertised spill files and bounds a long path list', () => {
    const text = payload(400)
    const withSpill = boundPersistedOutput(text, 2048, { spillPaths: ['/tmp/job-1.log'] })
    expect(withSpill.text).toContain('full stream: /tmp/job-1.log')
    expect(bytes(withSpill.text)).toBeLessThanOrEqual(2048)
    const many = boundPersistedOutput(text, 4096, {
      spillPaths: ['/tmp/one.log', '/tmp/two.log', `/tmp/${'p'.repeat(500)}.log`, '/tmp/four.log'],
    })
    expect(many.text).toContain('(+2 more)')
    expect(many.text).not.toContain('p'.repeat(300))
    expect(bytes(many.text)).toBeLessThanOrEqual(4096)
  })

  it('cuts on UTF-8 boundaries for multi-byte text at every limit near the marker', () => {
    const text = `${'汉'.repeat(200)}${'🙂'.repeat(100)}👨‍👩‍👧‍👦${'é'.repeat(100)}`
    for (let limit = 1; limit <= 400; limit += 1) {
      const result = boundPersistedOutput(text, limit)
      expect(bytes(result.text)).toBeLessThanOrEqual(limit)
      expect(result.text).not.toContain('\uFFFD')
      const body = result.text.startsWith(MARKER) ? result.text.slice(result.text.indexOf('\n') + 1) : result.text
      // Every retained body is a true suffix of the original, so no character was invented.
      expect(text.endsWith(body)).toBe(true)
    }
    const large = boundPersistedOutput(text, 4096)
    expect(large.text).not.toContain('\uFFFD')
    expect(text.endsWith(large.text.slice(large.text.indexOf('\n') + 1))).toBe(true)
  })

  it('always carries a marker once the ceiling can hold the shortest one', () => {
    const text = 'z'.repeat(5_000)
    // The marker is measured in JSON-encoded bytes, and its trailing newline
    // escapes to two, so the floor is the shortest marker for this payload.
    const shortest = encodeJsonBytes(`[output truncated: ${bytes(text)} bytes total]\n`)
    for (let limit = shortest; limit <= 400; limit += 1) {
      const result = boundPersistedOutput(text, limit)
      expect(result.text.startsWith(MARKER)).toBe(true)
      expect(bytes(result.text)).toBeLessThanOrEqual(limit)
    }
  })

  it('carries the original total and recall clause across a second bounding pass', () => {
    const text = payload(400)
    const once = boundPersistedOutput(text, 2048, { spillPaths: ['/tmp/job-7.log'] })
    expect(once.text).toContain('full stream: /tmp/job-7.log')
    const twice = boundPersistedOutput(once.text, 1200)
    expect(bytes(twice.text)).toBeLessThanOrEqual(1200)
    expect(twice.text).toContain(`${bytes(text)} bytes total`)
    expect(twice.text).toContain('full stream: /tmp/job-7.log')
    expect(twice.text.match(/\[output truncated:/gu)).toHaveLength(1)
    // A caller with fresher recovery data still wins over the carried clause.
    const rebound = boundPersistedOutput(once.text, 1200, { spillPaths: ['/tmp/newer.log'] })
    expect(rebound.text).toContain('/tmp/newer.log')
    expect(rebound.text).not.toContain('/tmp/job-7.log')
  })

  it('preserves producer text that merely resembles a marker', () => {
    // Not the marker grammar (no byte count), so it is content: the cap adds
    // its own marker and keeps this line in the retained tail.
    const ownLine = `${MARKER} this is my own first line]`
    const result = boundPersistedOutput(`${ownLine}\n${payload(300)}`, 512)
    expect(result.text.startsWith(`${MARKER} `)).toBe(true)
    expect(bytes(result.text)).toBeLessThanOrEqual(512)
    const small = boundPersistedOutput(`${ownLine}\nshort tail`, 64)
    expect(small.text.endsWith(`${ownLine}\nshort tail`)).toBe(true)
  })

  it('clips an advertised path without splitting a surrogate pair', () => {
    const path = `/tmp/${'🙂'.repeat(300)}.log`
    const result = boundPersistedOutput(payload(400), 2048, { spillPaths: [path] })
    expect(result.text).toContain('full stream:')
    expect(result.text).toContain('…')
    expect(result.text).not.toContain('\uFFFD')
    expect(bytes(result.text)).toBeLessThanOrEqual(2048)
  })

  it('degrades to a bare tail cut only below the shortest possible marker', () => {
    const text = 'y'.repeat(500)
    const result = boundPersistedOutput(text, 8)
    expect(bytes(result.text)).toBeLessThanOrEqual(8)
    expect(result.truncated).toBe(true)
    expect(result.text).toBe(text.slice(-8))
  })

  it('is idempotent and never stacks markers', () => {
    const once = boundPersistedOutput(payload(400), 1024)
    const twice = boundPersistedOutput(once.text, 1024)
    expect(twice.text).toBe(once.text)
    expect(twice.truncated).toBe(false)
    const marked = `${MARKER} 999 bytes total, kept 10 bytes; stale]\nTAIL`
    const rebound = boundPersistedOutput(marked, 48)
    expect(rebound.text.match(/\[output truncated:/gu)).toHaveLength(1)
    expect(rebound.text).toContain('TAIL')
  })

  it('bounds the JSON envelope a Session line adds to a documented maximum', () => {
    // Control characters expand six bytes each inside a JSON string, so the
    // largest serialized line per capped byte is the adversarial payload below.
    const text = '\u0001'.repeat(64 * 1024)
    const limit = 1024
    const result = boundPersistedOutput(text, limit)
    expect(bytes(result.text)).toBeLessThanOrEqual(limit)
    const line = JSON.stringify({
      type: 'job/callback-collection',
      data: { jobId: 'test-task-0123456789abcdef', text: result.text, callId: 'call-1' },
    })
    const inline = JSON.stringify(result.text)
    const envelope = bytes(line) - bytes(inline)
    expect(envelope).toBeLessThanOrEqual(EVENT_ENVELOPE_OVERHEAD_BYTES)
    expect(bytes(inline)).toBeLessThanOrEqual(result.limitBytes * 6 + 2)
  })

  it('reports accounting that a caller can assert on, without leaking internals', () => {
    const text = payload(50)
    const result = boundPersistedOutput(text, 512)
    expect(result.limitBytes).toBe(512)
    expect(result.originalBytes).toBe(bytes(text))
    expect(result.keptBytes + result.omittedBytes).toBe(result.originalBytes)
    expect(result.text.length).toBeGreaterThan(0)
  })
})

describe('encodeJsonBytes', () => {
  /** JSON.stringify is the oracle: its body length excludes the two quotes. */
  const oracle = (text: string): number => Buffer.byteLength(JSON.stringify(text), 'utf8') - 2

  it('matches JSON.stringify for every escaping class', () => {
    const corpus = [
      'plain ascii',
      'quote " here',
      'back \\ slash',
      'short \b\f\n\r\t escapes',
      '\u0000\u0001\u001f controls',
      'lone \ud800 surrogate',
      'emoji 🙂🙂 and family 👨‍👩‍👧‍👦',
      '日本語テキスト',
      'mixed "\u0001🙂\n"',
      '',
    ]
    for (const text of corpus) expect(encodeJsonBytes(text), JSON.stringify(text)).toBe(oracle(text))
  })

  it('matches JSON.stringify across a deterministic random corpus', () => {
    const alphabet = [
      0x00, 0x01, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1f, 0x20, 0x22, 0x5c, 0x7f,
      0x80, 0x7ff, 0x800, 0x3042, 0x1f600, 0xd800, 0xdbff, 0xdc00, 0xdfff,
    ]
    let seed = 9
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed
    }
    for (let round = 0; round < 200; round += 1) {
      let text = ''
      for (let index = 0; index < 12; index += 1) {
        const pool = alphabet[next() % alphabet.length] as number
        text += String.fromCodePoint(pool)
      }
      expect(encodeJsonBytes(text), JSON.stringify(text)).toBe(oracle(text))
    }
  })
})

describe('boundSnapshotField', () => {
  it('leaves a short value untouched and marks a long one with an explicit omission', () => {
    const short = boundSnapshotField('bash: npm test')
    expect(short.truncated).toBe(false)
    expect(short.text).toBe('bash: npm test')
    expect(short.omittedBytes).toBe(0)

    const raw = 'L'.repeat(100_000)
    const bounded = boundSnapshotField(raw)
    expect(bounded.truncated).toBe(true)
    expect(encodeJsonBytes(bounded.text)).toBeLessThanOrEqual(SNAPSHOT_FIELD_BUDGET_BYTES)
    expect(bounded.text).toContain('[truncated:')
    expect(bounded.keptBytes + bounded.omittedBytes).toBe(bounded.originalBytes)
    expect(bounded.text.startsWith('L')).toBe(true)
  })

  it('counts JSON escaping when the raw value is mostly quotes and control characters', () => {
    const raw = '"\u0001'.repeat(20_000)
    const bounded = boundSnapshotField(raw)
    expect(bounded.truncated).toBe(true)
    expect(encodeJsonBytes(bounded.text)).toBeLessThanOrEqual(SNAPSHOT_FIELD_BUDGET_BYTES)
    expect(bounded.text).not.toContain('\uFFFD')
  })
})
