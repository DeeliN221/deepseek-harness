import { describe, expect, it } from 'vitest'
import { decidePoll, SETTLE_MS, type PollInput } from '../src/client/switch-poll.ts'

/** Longest the panel waits. */
const WAIT_MS = 90_000

/**
 * One poll input with the fields a test is not asserting left at their common values.
 * @param overrides - fields the test sets.
 * @returns the input.
 */
function inputOf(overrides: Partial<PollInput> = {}): PollInput {
  return {
    status: { current: 'S1', pending: null },
    target: 'S2',
    accepted: true,
    sawPending: false,
    elapsedMs: 3_000,
    waitMs: WAIT_MS,
    ...overrides,
  }
}

describe('decidePoll', () => {
  it('waits while the host answers from the set it started on', () => {
    expect(decidePoll(inputOf())).toBe('wait')
  })

  it('keeps waiting while the switch is still pending, however long it takes before the deadline', () => {
    expect(decidePoll(inputOf({ status: { current: 'S1', pending: { phase: 'judge' } } }))).toBe('wait')
  })

  it('reports a finished switch as done even at the deadline', () => {
    expect(decidePoll(inputOf({ status: { current: 'S2', pending: null }, elapsedMs: WAIT_MS }))).toBe('done')
  })

  it('does not call a quiet host "not taken" before the request could be visible', () => {
    expect(decidePoll(inputOf({ elapsedMs: SETTLE_MS - 1 }))).toBe('wait')
  })

  it('reports a quiet host as not taken once a request it accepted has had time to appear', () => {
    expect(decidePoll(inputOf({ elapsedMs: SETTLE_MS }))).toBe('not-taken')
  })

  it('reports not taken as soon as a pending switch disappears without the target running', () => {
    expect(decidePoll(inputOf({ sawPending: true, elapsedMs: 2_000 }))).toBe('not-taken')
  })

  it('never concludes "not taken" from an answer it never requested', () => {
    expect(decidePoll(inputOf({ accepted: false, elapsedMs: WAIT_MS }))).toBe('timeout')
  })

  it('reports a host that stops answering as a timeout', () => {
    expect(decidePoll(inputOf({ status: null, elapsedMs: WAIT_MS }))).toBe('timeout')
    expect(decidePoll(inputOf({ status: null, elapsedMs: 1_000 }))).toBe('wait')
  })

  it('reports an intent that is still pending at the deadline as stalled, not timed out', () => {
    expect(decidePoll(inputOf({ status: { current: 'S1', pending: { phase: 'rollback' } }, elapsedMs: WAIT_MS }))).toBe('stalled')
  })
})
