import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type { SwitchTarget } from '@deepseek-ai/dsh-release-ledger'
import { systemdRuntime, type CommandResult, type CommandRunner } from '../src/runtime.ts'

/** Unit content shaped like a real one, absent the set under test. */
const UNIT = `[Unit]
Description=DeepSeek Harness Web UI
ConditionPathExists=/old/dsh-launch

[Service]
Environment=DSH_BIN=/old/dsh-launch
ExecStart=%h/.dsh/bin/dsh-web --port 3080

[Install]
WantedBy=default.target
`

/** Directory holding the unit file under test. */
let directory: string

/** Absolute path of that unit file. */
let unitPath: string

/** The set a test switches to. */
const TARGET: SwitchTarget = { id: '0.2.18-28c0ecb3-aaaaaaaa', setRoot: '/sets/s2' }

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-'))
  unitPath = join(directory, 'dsh.service')
  await writeFile(unitPath, UNIT, { encoding: 'utf8', mode: 0o600 })
})

/**
 * Build a runner that records calls and returns scripted exits.
 * @param failures - commands (as `file arg...`) that should exit non-zero.
 * @returns the runner plus the call log.
 */
function runnerOf(failures: readonly string[] = []): { run: CommandRunner; calls: string[] } {
  const calls: string[] = []
  const run: CommandRunner = async (file, args): Promise<CommandResult> => {
    const call = [file, ...args].join(' ')
    calls.push(call)
    return failures.includes(call)
      ? { code: 1, stdout: '', stderr: 'Unit dsh.service not found.' }
      : { code: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}

/** A runtime bound to the unit under test. */
function runtimeOf(failures: readonly string[] = []): { runtime: ReturnType<typeof systemdRuntime>; calls: string[] } {
  const { run, calls } = runnerOf(failures)
  const runtime = systemdRuntime({
    unitPath,
    unitName: 'dsh',
    run,
    probe: async () => ({
      version: '0.2.18',
      localPort401: true,
      processPath: '/sets/s2/dsh-launch',
      requiredPluginsActive: true,
      imageUploadOk: true,
      clientBundlesOk: true,
    }),
  })
  return { runtime, calls }
}

describe('systemdRuntime.activate', () => {
  it('pins the unit at the target set, verifies it, then reloads the manager', async () => {
    const { runtime, calls } = runtimeOf()
    await runtime.activate(TARGET)
    const written = await readFile(unitPath, 'utf8')
    expect(written).toContain('ConditionPathExists=/sets/s2/dsh-launch')
    expect(written).toContain('Environment=DSH_BIN=/sets/s2/dsh-launch')
    expect(written).toContain('ExecStart=%h/.dsh/bin/dsh-web --port 3080')
    expect(calls).toEqual(['systemctl --user daemon-reload'])
  })

  it('keeps the unit readable by the service manager', async () => {
    await runtimeOf().runtime.activate(TARGET)
    expect((await stat(unitPath)).mode & 0o777).toBe(0o600)
  })

  it('leaves no temporary file behind', async () => {
    await runtimeOf().runtime.activate(TARGET)
    expect((await readdir(directory)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('fails before touching the unit when the unit pins nothing to rewrite', async () => {
    const bare = join(directory, 'bare.service')
    await writeFile(bare, '[Service]\nExecStart=/bin/true\n', 'utf8')
    const runtime = systemdRuntime({
      unitPath: bare,
      unitName: 'dsh',
      run: runnerOf().run,
      probe: async () => { throw new Error('unused') },
    })
    await expect(runtime.activate(TARGET)).rejects.toThrow(/no DSH_BIN/)
    expect(await readFile(bare, 'utf8')).toBe('[Service]\nExecStart=/bin/true\n')
  })

  it('surfaces a failed daemon-reload instead of claiming the switch took', async () => {
    const { runtime } = runtimeOf(['systemctl --user daemon-reload'])
    await expect(runtime.activate(TARGET)).rejects.toThrow(/daemon-reload failed/)
  })

  it('puts the previous unit back when the manager refuses the reload', async () => {
    const { runtime } = runtimeOf(['systemctl --user daemon-reload'])
    await expect(runtime.activate(TARGET)).rejects.toThrow(/daemon-reload failed/)
    // A unit left pinned at the target while the switch is recorded as failed
    // would move the device on the next unrelated restart, outside any ledger.
    expect(await readFile(unitPath, 'utf8')).toBe(UNIT)
  })

  it('honours a custom launcher layout', async () => {
    const runtime = systemdRuntime({
      unitPath,
      unitName: 'dsh',
      launcher: root => `${root}/bin/launch`,
      run: runnerOf().run,
      probe: async () => { throw new Error('unused') },
    })
    await runtime.activate(TARGET)
    expect(await readFile(unitPath, 'utf8')).toContain('Environment=DSH_BIN=/sets/s2/bin/launch')
  })
})

describe('systemdRuntime.restart', () => {
  it('addresses a machine unit when the runtime is configured for one', async () => {
    const { run, calls } = runnerOf()
    const runtime = systemdRuntime({
      unitPath,
      unitName: 'dsh',
      scope: 'system',
      run,
      probe: async () => { throw new Error('unused') },
    })
    await runtime.activate(TARGET)
    await runtime.restart()
    expect(calls).toEqual(['systemctl daemon-reload', 'systemctl restart dsh'])
  })

  it('asks systemctl to restart the unit', async () => {
    const { runtime, calls } = runtimeOf()
    await runtime.restart()
    expect(calls).toEqual(['systemctl --user restart dsh'])
  })

  it('reports the unit name and stderr when the restart fails', async () => {
    const { runtime } = runtimeOf(['systemctl --user restart dsh'])
    await expect(runtime.restart()).rejects.toThrow(/restart dsh failed: Unit dsh\.service not found\./)
  })
})

describe('systemdRuntime.probe and clock', () => {
  it('passes the target straight through to the probe', async () => {
    const { runtime } = runtimeOf()
    expect((await runtime.probe(TARGET)).version).toBe('0.2.18')
  })

  it('uses the real clock unless one is injected', () => {
    const pinned = systemdRuntime({
      unitPath,
      unitName: 'dsh',
      run: runnerOf().run,
      probe: async () => { throw new Error('unused') },
      now: () => new Date('2026-12-01T10:00:00.000Z'),
    })
    expect(pinned.now().toISOString()).toBe('2026-12-01T10:00:00.000Z')
    expect(runtimeOf().runtime.now()).toBeInstanceOf(Date)
  })
})
