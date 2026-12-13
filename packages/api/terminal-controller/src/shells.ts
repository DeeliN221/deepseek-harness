/** Shell selection and Windows-interop discovery use the target execution provider. */
import type { SubprocessHandle, SubprocessRuntime, SubprocessTerminalEnvironment } from '@deepseek-ai/dsh-subprocess'
import type { TerminalShell, TerminalShellPlatform } from './types.ts'

/** A Windows drive that a Linux execution environment mounts as a directory. */
export interface WindowsDrive {
  /** Drive root inside the execution environment, such as `/mnt/c`. */
  readonly mount: string
  /** Windows drive letter, uppercase. */
  readonly drive: string
}

/** One shell's executable and startup arguments; its platform follows from the resolved executable. */
export interface ShellProfile {
  readonly path: string
  readonly args: readonly string[]
  readonly name: string
}

/** The facts one new terminal's shell choice depends on. */
export interface ShellSelection {
  /** Platform and default shell of the execution environment. */
  readonly environment: SubprocessTerminalEnvironment
  /** Explicit profile that starts every user terminal whatever the directory; omission follows the environment. */
  readonly configured: ShellProfile | undefined
  /** Executable names or paths permitted for shell selection, tried in order after the default. */
  readonly candidates: readonly string[]
  /** Windows drives whose interop shells are offered beside the environment's own. */
  readonly drives: readonly WindowsDrive[]
  /**
   * Whether a Windows shell starts by default. A user terminal follows its Session directory's drive; a sandboxed
   * Agent terminal keeps the environment's own platform.
   */
  readonly windows: boolean
}

/** PowerShell 7 and later install beside each other under a version directory. */
const POWERSHELL_VERSIONS = ['8', '7'] as const

/**
 * The shells Windows installs itself, in preference order, each relative to a drive root.
 *
 * Preference is by shell rather than by drive: a PowerShell on any mounted drive serves every drive, so it outranks
 * `cmd.exe` wherever that one is installed.
 */
const WINDOWS_SHELLS: readonly string[] = [
  'Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
  ...POWERSHELL_VERSIONS.map(version => `Program Files/PowerShell/${version}/pwsh.exe`),
  'Windows/System32/cmd.exe',
]
/** Bound on the mount-table read; a Linux mount table is far smaller than this. */
const MAX_MOUNT_TABLE_BYTES = 262_144

/**
 * Resolve the configured shell or the execution environment's default shell.
 * @param subprocess - target execution provider.
 * @param configured - optional profile overriding the environment's default shell.
 * @param signal - resolution cancellation.
 * @returns one verified shell; a declared default that cannot resolve rejects.
 */
export async function resolveShell(
  subprocess: SubprocessRuntime, configured: ShellProfile | undefined, signal: AbortSignal,
): Promise<TerminalShell> {
  let shell = configured
  if (shell === undefined) {
    const environment = await subprocess.terminalEnvironment(signal)
    shell = shellProfile(environment.defaultShell ?? (environment.platform === 'windows' ? 'cmd.exe' : '/bin/sh'))
  }
  return resolveProfile(subprocess, shell, signal)
}

/**
 * Describe one executable as an interactive shell for the platform it runs on.
 *
 * The arguments start the shell the way a desktop terminal does — an interactive POSIX shell, or PowerShell with only
 * its logo suppressed — so the shell's own startup files stay in charge of aliases, functions, and completion. Only
 * `cmd.exe` needs none.
 * @param path - executable path or PATH name.
 * @returns the profile with its platform and startup arguments.
 */
export function shellProfile(path: string): TerminalShell {
  const name = executableName(path)
  const kind = shellKind(path)
  return {
    path,
    name,
    args: kind === 'cmd' ? [] : kind === 'pwsh' || kind === 'powershell' ? ['-NoLogo'] : ['-i'],
    platform: shellPlatform(path),
  }
}

/**
 * Report the platform a shell executable runs on.
 * @param path - executable path or PATH name.
 * @returns `windows` for a `.exe` executable, `posix` otherwise.
 */
export function shellPlatform(path: string): TerminalShellPlatform {
  return /\.exe$/iu.test(executableName(path)) ? 'windows' : 'posix'
}

/**
 * Find a discovered shell by executable name, ignoring letter case and `.exe`.
 * @param shells - verified shells in preference order.
 * @param name - executable name or path.
 * @returns the first matching shell.
 */
export function findShell(shells: readonly TerminalShell[], name: string): TerminalShell | undefined {
  const kind = shellKind(name)
  return shells.find(shell => shellKind(shell.path) === kind)
}

/**
 * Resolve the shell a new terminal starts by default.
 *
 * An explicit profile wins; otherwise a Windows drive of the Session directory starts the first Windows shell the
 * drive provides, and every other environment starts its own default shell.
 * @param subprocess - target execution provider.
 * @param selection - environment facts, explicit profile, and mounted drives.
 * @param signal - resolution cancellation.
 * @returns one verified shell; a default that cannot resolve rejects.
 */
export async function defaultShell(
  subprocess: SubprocessRuntime, selection: ShellSelection, signal: AbortSignal,
): Promise<TerminalShell> {
  const { configured, environment } = selection
  if (configured !== undefined) return resolveProfile(subprocess, configured, signal)
  if (selection.windows) {
    for (const relative of WINDOWS_SHELLS) {
      for (const drive of selection.drives) {
        const shell = await verifiedShell(subprocess, shellProfile(`${drive.mount}/${relative}`), signal)
        if (shell !== undefined) return shell
      }
    }
  }
  const environmentDefault = environment.defaultShell
    ?? (environment.platform === 'windows' ? 'cmd.exe' : '/bin/sh')
  return resolveProfile(subprocess, shellProfile(environmentDefault), signal)
}

/**
 * Discover every shell a new terminal can start, the default one first.
 * @param subprocess - target execution provider.
 * @param selection - environment facts, explicit profile, candidates, and mounted drives.
 * @param signal - discovery cancellation.
 * @returns verified shells, keeping the earliest entry per executable name ignoring case and `.exe`.
 */
export async function discoverShells(
  subprocess: SubprocessRuntime, selection: ShellSelection, signal: AbortSignal,
): Promise<TerminalShell[]> {
  const preferred = await defaultShell(subprocess, selection, signal)
  const probed = await Promise.all([
    ...selection.candidates.map(candidate => verifiedShell(subprocess, shellProfile(candidate), signal)),
    ...selection.drives.flatMap(drive => windowsShellPaths(drive.mount)
      .map(path => verifiedShell(subprocess, shellProfile(path), signal))),
  ])
  const shells = new Map<string, TerminalShell>([[shellKind(preferred.path), preferred]])
  for (const shell of probed) {
    if (shell === undefined) continue
    const kind = shellKind(shell.path)
    if (!shells.has(kind)) shells.set(kind, shell)
  }
  return [...shells.values()]
}

/**
 * Report whether a directory belongs to a mounted Windows drive.
 * @param cwd - Session directory.
 * @param drives - mounted Windows drives.
 * @returns true when the directory is a drive root or inside one.
 */
export function onWindowsDrive(cwd: string, drives: readonly WindowsDrive[]): boolean {
  return drives.some(drive => cwd === drive.mount || cwd.startsWith(drive.mount.endsWith('/') ? drive.mount : `${drive.mount}/`))
}

/**
 * Read the Windows drives the execution environment mounts for WSL interop.
 * @param subprocess - target execution provider.
 * @param graceMs - bound on the mount-table read.
 * @param signal - cancellation; aborting rejects instead of reporting no drives.
 * @returns mounted drives in table order; an environment without a Linux mount table reports none.
 */
export async function windowsDrives(
  subprocess: SubprocessRuntime, graceMs: number, signal: AbortSignal,
): Promise<WindowsDrive[]> {
  let handle: SubprocessHandle
  try {
    handle = subprocess.spawn({
      argv: ['cat', '/proc/self/mounts'],
      cwd: '/',
      stdio: { stdin: 'ignore', stdout: { maxBytes: MAX_MOUNT_TABLE_BYTES }, stderr: { maxBytes: 4096 } },
      graceMs,
      signal,
    })
    const { exitCode } = await handle.done
    if (exitCode !== 0) return []
  } catch {
    // Interop shells only sharpen the default; an environment without this read keeps its own shells.
    signal.throwIfAborted()
    return []
  }
  return parseWindowsDrives(handle.collected.stdout?.readFrom(0).text ?? '')
}

/**
 * List the Windows drives in one Linux mount table.
 * @param table - `/proc/self/mounts` text.
 * @returns one entry per drive letter, keeping the first mount of a repeated drive.
 */
export function parseWindowsDrives(table: string): WindowsDrive[] {
  const drives = new Map<string, WindowsDrive>()
  for (const line of table.split('\n')) {
    const [source = '', mount, type, options = ''] = line.split(' ')
    if (mount === undefined || (type !== '9p' && type !== 'drvfs')) continue
    const letter = /(?:^|;)path=([A-Za-z]):/u.exec(options)?.[1] ?? /^([A-Za-z]):/u.exec(source)?.[1]
    if (letter === undefined) continue
    const drive = letter.toUpperCase()
    if (!drives.has(drive)) drives.set(drive, { mount, drive })
  }
  return [...drives.values()]
}

/**
 * List the Windows shell executables to probe on one drive, in preference order.
 * @param mount - drive root inside the execution environment.
 * @returns absolute paths; a missing file is skipped by verification.
 */
export function windowsShellPaths(mount: string): string[] {
  return WINDOWS_SHELLS.map(relative => `${mount}/${relative}`)
}

async function resolveProfile(
  subprocess: SubprocessRuntime, shell: ShellProfile, signal: AbortSignal,
): Promise<TerminalShell> {
  const path = await subprocess.resolveExecutable(shell.path, undefined, signal)
  // A provider may resolve a declared name to another path; the declared executable still says which side it runs on.
  const platform = shellPlatform(shell.path) === 'windows' || shellPlatform(path) === 'windows' ? 'windows' : 'posix'
  return { ...shell, path, platform }
}

async function verifiedShell(
  subprocess: SubprocessRuntime, shell: ShellProfile, signal: AbortSignal,
): Promise<TerminalShell | undefined> {
  try {
    return await resolveProfile(subprocess, shell, signal)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'SubprocessExecutableNotFoundError') return undefined
    throw error
  }
}

function executableName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

function shellKind(path: string): string {
  return executableName(path).toLowerCase().replace(/\.exe$/u, '')
}
