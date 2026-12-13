/** Windows interop shell discovery, platform tagging and the directory-based default. */
import { SubprocessExecutableNotFoundError, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultShell, discoverShells, onWindowsDrive, parseWindowsDrives, shellProfile, windowsDrives, windowsShellPaths,
  type ShellSelection,
} from '../src/shells.ts'

const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const CMD = '/mnt/c/Windows/System32/cmd.exe'
const PWSH = '/mnt/c/Program Files/PowerShell/7/pwsh.exe'
const DATA_PWSH = '/mnt/d/Program Files/PowerShell/7/pwsh.exe'

/** A WSL2 `/proc/self/mounts` excerpt: the system drive, an unmounted share, and the distro's own mounts. */
const MOUNT_TABLE = [
  'drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222;dmask=222 0 0',
  'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0',
  'none /mnt/wsl tmpfs rw,relatime 0 0',
  '',
].join('\n')

function drives(): { mount: string; drive: string }[] {
  return parseWindowsDrives(MOUNT_TABLE)
}

/**
 * A subprocess provider that resolves only the named executables and answers the mount-table read.
 * @param installed - executable paths the provider can resolve.
 * @param table - text the mount-table read returns.
 * @param exitCode - mount-table read exit code.
 * @returns typed spies plus the provider under test.
 */
function provider(installed: readonly string[], table: string | (() => string) = MOUNT_TABLE, exitCode = 0) {
  const terminalEnvironment = vi.fn(async () => ({ platform: 'posix' as const, defaultShell: '/bin/bash' }))
  const resolveExecutable = vi.fn(async (path: string) => {
    if (installed.includes(path)) return path
    throw new SubprocessExecutableNotFoundError(`subprocess: ${path} is not an executable file`)
  })
  const spawn = vi.fn((_spec: SubprocessSpawnSpec) => {
    const text = typeof table === 'function' ? table() : table
    return {
      collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) } },
      done: Promise.resolve({ exitCode, signal: null }),
    }
  })
  return { provider: { terminalEnvironment, resolveExecutable, spawn } as never, resolveExecutable, spawn }
}

describe('parseWindowsDrives', () => {
  it('reads the drive letter of an interop mount and ignores shares and non-interop mounts', () => {
    expect(drives()).toEqual([{ mount: '/mnt/c', drive: 'C' }])
  })

  it('accepts a WSL1 drvfs mount and keeps the first mount of a repeated drive', () => {
    const table = [
      'C:\\ /mnt/c drvfs rw,noatime,uid=1000 0 0',
      'D:\\ /data 9p rw,aname=drvfs;path=D:\\;uid=1000 0 0',
      'D:\\ /data-again 9p rw,aname=drvfs;path=D:\\;uid=1000 0 0',
      '',
    ].join('\n')
    expect(parseWindowsDrives(table)).toEqual([
      { mount: '/mnt/c', drive: 'C' },
      { mount: '/data', drive: 'D' },
    ])
  })
})

describe('shellProfile', () => {
  it('tags a POSIX shell interactive and a Windows shell by its executable suffix', () => {
    expect(shellProfile('/usr/bin/zsh')).toEqual({ path: '/usr/bin/zsh', name: 'zsh', args: ['-i'], platform: 'posix' })
    expect(shellProfile(POWERSHELL)).toEqual({ path: POWERSHELL, name: 'powershell.exe', args: ['-NoLogo'], platform: 'windows' })
    expect(shellProfile(CMD)).toEqual({ path: CMD, name: 'cmd.exe', args: [], platform: 'windows' })
  })
})

describe('windowsShellPaths', () => {
  it('offers the shells Windows installs itself, PowerShell first', () => {
    const paths = windowsShellPaths('/mnt/c')
    expect(paths[0]).toBe(POWERSHELL)
    expect(paths).toContain(CMD)
    expect(paths).toContain(PWSH)
  })
})

/** Selection facts for a POSIX execution environment whose directory decides the platform. */
function selection(overrides: Partial<ShellSelection> = {}): ShellSelection {
  return {
    environment: { platform: 'posix', defaultShell: '/bin/bash' },
    configured: undefined,
    candidates: ['bash'],
    drives: drives(),
    windows: true,
    ...overrides,
  }
}

describe('defaultShell', () => {
  it('starts the first Windows shell the drive provides for a Windows directory', async () => {
    const { provider: subprocess } = provider(['/bin/bash', POWERSHELL, CMD])
    const shell = await defaultShell(subprocess, selection(), new AbortController().signal)
    expect(shell).toEqual({ path: POWERSHELL, name: 'powershell.exe', args: ['-NoLogo'], platform: 'windows' })
  })

  it('starts the environment default shell for every other directory', async () => {
    const { provider: subprocess } = provider(['/bin/bash', POWERSHELL])
    const shell = await defaultShell(subprocess, selection({ windows: false }), new AbortController().signal)
    expect(shell).toEqual({ path: '/bin/bash', name: 'bash', args: ['-i'], platform: 'posix' })
  })

  it('keeps an explicit profile on every platform', async () => {
    const configured = { path: '/bin/zsh', name: 'zsh', args: ['-i'] }
    const { provider: subprocess } = provider(['/bin/zsh', POWERSHELL])
    const shell = await defaultShell(subprocess, selection({ configured }), new AbortController().signal)
    expect(shell).toMatchObject({ path: '/bin/zsh', platform: 'posix' })
  })

  it('falls back to the environment default when the drive provides no Windows shell', async () => {
    const { provider: subprocess } = provider(['/bin/bash'])
    const shell = await defaultShell(subprocess, selection(), new AbortController().signal)
    expect(shell).toMatchObject({ path: '/bin/bash', platform: 'posix' })
  })
})

describe('defaultShell across mounted drives', () => {
  const twoDrives = [{ mount: '/mnt/c', drive: 'C' }, { mount: '/mnt/d', drive: 'D' }]

  it('prefers a PowerShell on a later drive over cmd.exe on the first', async () => {
    const { provider: subprocess } = provider([CMD, DATA_PWSH])
    const shell = await defaultShell(subprocess, selection({ drives: twoDrives }), new AbortController().signal)
    expect(shell.path).toBe(DATA_PWSH)
  })

  it('serves a directory on a drive without Windows from the drive that has it', async () => {
    const { provider: subprocess } = provider([POWERSHELL])
    expect(onWindowsDrive('/mnt/d/vault', twoDrives)).toBe(true)
    const shell = await defaultShell(subprocess, selection({ drives: twoDrives }), new AbortController().signal)
    expect(shell.path).toBe(POWERSHELL)
  })

  it('reads the mount table for every selection, so a newly mounted drive is offered', async () => {
    let table = 'C:\\134 /mnt/c 9p rw,aname=drvfs;path=C:\\;uid=1000 0 0\n'
    const { provider: subprocess } = provider(['/bin/bash', DATA_PWSH], () => table)
    const first = await windowsDrives(subprocess, 100, new AbortController().signal)
    expect(first.map(drive => drive.drive)).toEqual(['C'])
    table += 'D:\\134 /mnt/d 9p rw,aname=drvfs;path=D:\\;uid=1000 0 0\n'
    const second = await windowsDrives(subprocess, 100, new AbortController().signal)
    expect(second.map(drive => drive.drive)).toEqual(['C', 'D'])
    const shells = await discoverShells(subprocess, selection({ drives: second }), new AbortController().signal)
    expect(shells.map(shell => shell.path)).toContain(DATA_PWSH)
  })
})

describe('onWindowsDrive', () => {
  it('accepts the drive root and everything below it', () => {
    const mounted = drives()
    expect(onWindowsDrive('/mnt/c', mounted)).toBe(true)
    expect(onWindowsDrive('/mnt/c/Users/xbugs/vault', mounted)).toBe(true)
    expect(onWindowsDrive('/mnt/cx/vault', mounted)).toBe(false)
    expect(onWindowsDrive('/home/xbugs/vault', mounted)).toBe(false)
  })
})

describe('windowsDrives', () => {
  it('parses the mount table read in the execution environment', async () => {
    const { provider: subprocess, spawn } = provider([])
    expect(await windowsDrives(subprocess, 100, new AbortController().signal)).toEqual([{ mount: '/mnt/c', drive: 'C' }])
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ argv: ['cat', '/proc/self/mounts'] }))
  })

  it('reports no drives when the environment cannot read a mount table', async () => {
    const failed = provider([], MOUNT_TABLE, 1)
    expect(await windowsDrives(failed.provider, 100, new AbortController().signal)).toEqual([])
    const missing = {
      terminalEnvironment: vi.fn(),
      resolveExecutable: vi.fn(),
      spawn: vi.fn(() => { throw new Error('no mount table') }),
    } as never
    expect(await windowsDrives(missing, 100, new AbortController().signal)).toEqual([])
  })
})

describe('discoverShells', () => {
  it('lists the default first, then the candidates and the drive shells it has not listed yet', async () => {
    const { provider: subprocess } = provider(['/bin/bash', 'bash', POWERSHELL, CMD])
    const windows = await discoverShells(subprocess, selection(), new AbortController().signal)
    expect(windows.map(shell => shell.name)).toEqual(['powershell.exe', 'bash', 'cmd.exe'])

    const posix = await discoverShells(subprocess, selection({ windows: false }), new AbortController().signal)
    expect(posix.map(shell => shell.name)).toEqual(['bash', 'powershell.exe', 'cmd.exe'])
  })

  it('lists an explicit profile first and one entry per executable name', async () => {
    const configured = { path: '/bin/zsh', name: 'zsh', args: ['-i'] }
    const { provider: subprocess } = provider(['/bin/zsh', '/usr/bin/zsh', POWERSHELL])
    const shells = await discoverShells(subprocess, selection({ configured, candidates: ['zsh', 'bash'] }), new AbortController().signal)
    expect(shells.map(shell => shell.path)).toEqual(['/bin/zsh', POWERSHELL])
  })

  it('skips a Windows shell the drive does not provide instead of failing discovery', async () => {
    const { provider: subprocess } = provider(['/bin/bash'])
    const shells = await discoverShells(subprocess, selection(), new AbortController().signal)
    expect(shells.map(shell => shell.path)).toEqual(['/bin/bash'])
  })
})
