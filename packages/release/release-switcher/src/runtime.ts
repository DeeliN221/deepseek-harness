/** Driving a systemd user unit as a switch runtime. @module @deepseek-ai/dsh-release-switcher/runtime */

import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { HealthGateObservation, SwitchRuntime, SwitchTarget } from '@deepseek-ai/dsh-release-ledger'
import { assertPinned, rewriteUnit, type UnitPin } from './unit.ts'

/** Outcome of one command the runtime ran. */
export interface CommandResult {
  /** Process exit code. */
  readonly code: number
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
}

/** Runs one command and resolves with its outcome; it must not reject on a non-zero exit. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<CommandResult>

/** Everything the systemd runtime needs from its host. */
export interface SystemdRuntimeOptions {
  /** Absolute path of the unit file that decides which build starts. */
  readonly unitPath: string
  /** Unit name systemctl addresses, such as `dsh`. */
  readonly unitName: string
  /** Launcher path inside a set root; defaults to `<setRoot>/dsh-launch`. */
  readonly launcher?: (setRoot: string) => string
  /** Command runner, injected so a test never touches a real service manager. */
  readonly run: CommandRunner
  /** Observe the host after a restart. */
  readonly probe: (target: SwitchTarget) => Promise<HealthGateObservation>
  /** Clock, injected so a test can pin timestamps. */
  readonly now?: () => Date
}

/**
 * The launcher path a set root implies.
 * @param setRoot - absolute directory a set is installed under.
 * @returns the launcher inside it.
 */
function defaultLauncher(setRoot: string): string {
  return `${setRoot}/dsh-launch`
}

/**
 * Replace a file by writing beside it and renaming over it.
 *
 * A rename within one directory either lands whole or not at all, so an
 * interrupted write can never leave a unit file that starts neither build. The
 * previous mode is carried over because systemd silently ignores a unit it
 * cannot read.
 * @param path - absolute file to replace.
 * @param content - complete new content.
 */
export async function replaceFile(path: string, content: string): Promise<void> {
  const temporary = join(dirname(path), `.${process.pid}-${Date.now()}.unit.tmp`)
  let mode = 0o644
  try {
    mode = (await stat(path)).mode
  } catch {
    // A unit that does not exist yet is written with the default mode.
  }
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode })
    await chmod(temporary, mode)
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/**
 * Build the runtime that performs a switch on a systemd user unit.
 *
 * Activation rewrites the two directives that pin the build and reloads the
 * service manager; it does not restart, so a caller that wants the change to
 * take effect must ask for the restart explicitly. Splitting them keeps the
 * failure of "could not write the unit" distinguishable from "the new build did
 * not come up", which is the difference between a refused switch and a rollback.
 * @param options - unit path and name, the probe, and the injected command runner.
 * @returns a runtime the switch transaction can drive.
 */
export function systemdRuntime(options: SystemdRuntimeOptions): SwitchRuntime {
  const launcher = options.launcher ?? defaultLauncher
  const now = options.now ?? ((): Date => new Date())

  /**
   * Run one command and fail loudly on a non-zero exit.
   * @param file - executable to run.
   * @param args - its arguments.
   * @param what - human name of the step, for the failure message.
   */
  async function mustRun(file: string, args: readonly string[], what: string): Promise<void> {
    const result = await options.run(file, args)
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
      throw new Error(`${what} failed: ${detail}`)
    }
  }

  return {
    async activate(target: SwitchTarget): Promise<void> {
      const pin: UnitPin = { binPath: launcher(target.setRoot), conditionPath: launcher(target.setRoot) }
      const current = await readFile(options.unitPath, 'utf8')
      const next = rewriteUnit(current, pin)
      await replaceFile(options.unitPath, next)
      assertPinned(await readFile(options.unitPath, 'utf8'), pin)
      await mustRun('systemctl', ['--user', 'daemon-reload'], 'daemon-reload')
    },
    async restart(): Promise<void> {
      await mustRun('systemctl', ['--user', 'restart', options.unitName], `restart ${options.unitName}`)
    },
    probe: options.probe,
    now,
  }
}
