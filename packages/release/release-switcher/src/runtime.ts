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
  /** `user` for a `systemctl --user` unit, `system` for a machine unit; defaults to `user`. */
  readonly scope?: 'user' | 'system'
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

/** Everything activating one set needs from the device. */
export interface UnitActivationOptions {
  /** Absolute path of the unit file that decides which build starts. */
  readonly unitPath: string
  /** `user` for a `systemctl --user` unit, `system` for a machine unit. */
  readonly scope: 'user' | 'system'
  /** Command runner, injected so a test never touches a service manager. */
  readonly run: CommandRunner
  /** Launcher path inside a set root; defaults to `<setRoot>/dsh-launch`. */
  readonly launcher?: (setRoot: string) => string
}

/**
 * Point one unit at a release set and reload the service manager.
 *
 * The file is rewritten atomically and read back before the reload. A reload the
 * manager refuses is undone by writing the previous content back: a unit left
 * pinned at the target while the switch is recorded as failed would move the
 * device on the next unrelated restart, outside any ledger entry.
 * @param options - unit path, scope, and the injected command runner.
 * @param target - set to pin the unit at.
 * @throws Error when the unit carries no pin, when the write does not verify, or when the reload fails.
 */
export async function activateUnit(options: UnitActivationOptions, target: SwitchTarget): Promise<void> {
  const launcher = options.launcher ?? defaultLauncher
  const pin: UnitPin = { binPath: launcher(target.setRoot), conditionPath: launcher(target.setRoot) }
  const current = await readFile(options.unitPath, 'utf8')
  const next = rewriteUnit(current, pin)
  await replaceFile(options.unitPath, next)
  assertPinned(await readFile(options.unitPath, 'utf8'), pin)
  const scope = options.scope === 'user' ? ['--user'] : []
  const reload = await options.run('systemctl', [...scope, 'daemon-reload'])
  if (reload.code === 0) return
  const detail = reload.stderr.trim() || reload.stdout.trim() || `exit ${reload.code}`
  let undo = 'the unit was put back'
  try {
    await restoreUnit(options, current)
  } catch (error) {
    undo = `the unit could not be put back: ${error instanceof Error ? error.message : String(error)}`
  }
  throw new Error(`daemon-reload failed: ${detail}; ${undo}`)
}

/**
 * Put a unit back the way it was and reload the manager.
 *
 * This is what makes a refused restart tell the truth: a unit left pinned at the
 * target while the switch is recorded as failed would move the device on the
 * next unrelated restart, outside any ledger entry.
 * @param options - unit path, scope, and the injected command runner.
 * @param text - the unit content to restore.
 * @throws Error when the manager refuses the reload.
 */
export async function restoreUnit(
  options: { readonly unitPath: string; readonly scope: 'user' | 'system'; readonly run: CommandRunner },
  text: string,
): Promise<void> {
  await replaceFile(options.unitPath, text)
  const scope = options.scope === 'user' ? ['--user'] : []
  const reload = await options.run('systemctl', [...scope, 'daemon-reload'])
  if (reload.code !== 0) {
    const detail = reload.stderr.trim() || reload.stdout.trim() || `exit ${reload.code}`
    throw new Error(`daemon-reload failed: ${detail}`)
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
  const scope = options.scope ?? 'user'
  async function mustRun(file: string, args: readonly string[], what: string): Promise<void> {
    const result = await options.run(file, args)
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
      throw new Error(`${what} failed: ${detail}`)
    }
  }

  return {
    async activate(target: SwitchTarget): Promise<void> {
      await activateUnit({ unitPath: options.unitPath, scope, run: options.run, launcher }, target)
    },
    async restart(): Promise<void> {
      const args = scope === 'user' ? ['--user', 'restart', options.unitName] : ['restart', options.unitName]
      await mustRun('systemctl', args, `restart ${options.unitName}`)
    },
    probe: options.probe,
    now,
  }
}
