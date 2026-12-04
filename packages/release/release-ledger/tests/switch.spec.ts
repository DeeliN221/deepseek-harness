import { describe, expect, it } from 'vitest'
import type { GateVerdict } from '../src/health.ts'
import { releaseSetId } from '../src/release-set.ts'
import { performSwitch, type SwitchPlan, type SwitchRuntime, type SwitchTarget } from '../src/switch.ts'
import type { HealthGateObservation, LedgerEntry, ReleaseSet } from '../src/types.ts'

/** The set under test. */
const SET: ReleaseSet = {
  id: releaseSetId('0.2.18', '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037', 'a'.repeat(64)),
  version: '0.2.18',
  sourceCommit: '28c0ecb3ca082d33548dd5b7c6216e5d2cf81037',
  manifestSha256: 'd'.repeat(64),
  profileSha256: 'a'.repeat(64),
  plugins: [
    { name: '@deepseek-ai/dsh-base', version: '0.2.18', sha256: 'b'.repeat(64) },
    { name: 'dsh-bot-team', version: '1.3.2', sha256: 'c'.repeat(64) },
    { name: 'craft-reasoning', version: '2026.11.18', sha256: 'e'.repeat(64) },
  ],
}

/** Root the new set installs under. */
const ROOT = '/home/x/.local/share/dsh/release-sets/s1'

/** The set a rollback returns to. */
const PREVIOUS: SwitchTarget = { id: '0.2.15-40a397ee-bbbbbbbb', setRoot: '/home/x/.local/share/dsh/release-sets/s0' }

/** An observation that passes every criterion for SET. */
const HEALTHY: HealthGateObservation = {
  version: '0.2.18',
  localPort401: true,
  processPath: `${ROOT}/dsh-launch`,
  requiredPluginsActive: true,
  imageUploadOk: true,
  clientBundlesOk: true,
}

/** A plan switching to SET, optionally with a rollback target. */
function plan(overrides: Partial<SwitchPlan> = {}): SwitchPlan {
  return {
    device: 'home',
    actor: 'ui',
    set: SET,
    setRoot: ROOT,
    previous: null,
    allowlist: { plugins: SET.plugins.map(pin => pin.name) },
    ...overrides,
  }
}

/** Recorded effects, so a test can assert what the runtime was asked to do. */
interface Recorder {
  readonly calls: string[]
  readonly activated: SwitchTarget[]
  restarts: number
}

/**
 * Build a runtime whose every step can be made to succeed or fail.
 * @param options - observation to report, whether restart fails, clock step per call.
 * @returns the runtime plus the call recorder.
 */
function runtimeOf(options: {
  observation?: HealthGateObservation
  failRestartAt?: number
  clock?: () => Date
} = {}): { runtime: SwitchRuntime; recorder: Recorder } {
  const recorder: Recorder = { calls: [], activated: [], restarts: 0 }
  const runtime: SwitchRuntime = {
    async activate(target) {
      recorder.calls.push(`activate:${target.id}`)
      recorder.activated.push(target)
    },
    async restart() {
      recorder.calls.push('restart')
      recorder.restarts += 1
      if (options.failRestartAt === recorder.restarts) throw new Error('systemctl restart failed')
    },
    async probe(target) {
      recorder.calls.push(`probe:${target.id}`)
      return options.observation ?? HEALTHY
    },
    now: options.clock ?? (() => new Date('2026-12-01T10:00:00.000Z')),
  }
  return { runtime, recorder }
}

/** Collect entries a switch writes. */
function sink(): { entries: LedgerEntry[]; append: (entry: LedgerEntry) => Promise<void> } {
  const entries: LedgerEntry[] = []
  return {
    entries,
    append: async (entry) => {
      entries.push(entry)
    },
  }
}

describe('performSwitch', () => {
  it('commits a healthy target and records the allowlist filter', async () => {
    const { runtime, recorder } = runtimeOf()
    const { entries, append } = sink()
    const outcome = await performSwitch(
      plan({ allowlist: { plugins: ['@deepseek-ai/dsh-base', 'craft-reasoning'] } }),
      runtime,
      append,
    )
    expect(recorder.calls).toEqual([`activate:${SET.id}`, 'restart', `probe:${SET.id}`])
    expect(outcome.entry.result).toBe('committed')
    expect(outcome.entry.filteredPlugins).toEqual(['dsh-bot-team'])
    expect(outcome.rolledBack).toBe(false)
    expect(entries).toEqual([outcome.entry])
  })

  it('records a failing target even when there is nothing to roll back to', async () => {
    const { runtime, recorder } = runtimeOf({ observation: { ...HEALTHY, imageUploadOk: false } })
    const { entries, append } = sink()
    const failure = performSwitch(plan(), runtime, append)
    await expect(failure).rejects.toThrow(/health gate failed: imageUploadOk/)
    expect(recorder.calls).toEqual([`activate:${SET.id}`, 'restart', `probe:${SET.id}`])
    expect(entries).toHaveLength(1)
    expect(entries[0]?.result).toBe('failed')
    expect(entries[0]?.rollbackTo).toBeNull()
  })

  it('points the device back at the previous set when the target fails', async () => {
    const { runtime, recorder } = runtimeOf({ observation: { ...HEALTHY, imageUploadOk: false } })
    const { entries, append } = sink()
    await expect(performSwitch(plan({ previous: PREVIOUS }), runtime, append)).rejects.toThrow(/health gate failed/)
    expect(recorder.activated).toEqual([{ id: SET.id, setRoot: ROOT }, PREVIOUS])
    expect(recorder.restarts).toBe(2)
    expect(entries[0]?.result).toBe('rolled-back')
    expect(entries[0]?.rollbackTo).toBe(PREVIOUS.id)
    expect(entries[0]?.fromReleaseSetId).toBe(PREVIOUS.id)
  })

  it('reports a failure rather than a rollback when pointing back does not restart', async () => {
    const { runtime } = runtimeOf({ observation: { ...HEALTHY, version: '0.2.19' }, failRestartAt: 2 })
    const { entries, append } = sink()
    await expect(performSwitch(plan({ previous: PREVIOUS }), runtime, append)).rejects.toThrow(/health gate failed/)
    expect(entries[0]?.result).toBe('failed')
    expect(entries[0]?.rollbackTo).toBeNull()
  })

  it('measures the elapsed time from the runtime clock', async () => {
    const ticks = [
      new Date('2026-12-01T10:00:00.000Z'),
      new Date('2026-12-01T10:00:04.500Z'),
    ]
    let index = 0
    const { runtime } = runtimeOf({ clock: () => ticks[index++] ?? ticks[1] as Date })
    const { append } = sink()
    const outcome = await performSwitch(plan(), runtime, append)
    expect(outcome.entry.durationMs).toBe(4500)
    expect(outcome.entry.ts).toBe('2026-12-01T10:00:00.000Z')
  })

  it('attaches the entry and verdict to the thrown error so a panel can show them', async () => {
    const { runtime } = runtimeOf({ observation: { ...HEALTHY, requiredPluginsActive: false } })
    const { append } = sink()
    const error = await performSwitch(plan({ previous: PREVIOUS }), runtime, append).catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(Error)
    const attached = error as Error & { verdict: GateVerdict; rolledBack: boolean; entry: LedgerEntry }
    expect(attached.verdict.failures.map(check => check.id)).toEqual(['requiredPluginsActive'])
    expect(attached.rolledBack).toBe(true)
    expect(attached.entry.result).toBe('rolled-back')
  })
})
