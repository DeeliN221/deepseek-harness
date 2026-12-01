/**
 * Host effects a real switch needs: the command runner, unit activation, and the
 * launch token.
 *
 * @module @deepseek-ai/dsh-release-switcher/host
 */

import { execFile } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { ProbeFetch } from './probe.ts'
import type { CommandResult, CommandRunner } from './runtime.ts'

/** The launcher path a set root implies. */
export function launcherOf(setRoot: string): string {
  return `${setRoot}/dsh-launch`
}

/**
 * Run one command through `child_process.execFile`.
 *
 * A non-zero exit resolves rather than rejects, because the caller distinguishes
 * "the command said no" from "the command could not run" by reading the code.
 * @param file - executable to run.
 * @param args - its arguments.
 * @returns exit code, standard output, and standard error.
 */
export const runCommand: CommandRunner = (file, args) => new Promise<CommandResult>((resolve) => {
  execFile(file, [...args], { timeout: 60_000 }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
    resolve({ code, stdout, stderr })
  })
})

/**
 * Adapt the process's own `fetch` to the probe's narrower client.
 * @param url - absolute URL to request.
 * @param init - method, headers, body, and redirect policy.
 * @returns the status, header reader, and body text the probe uses.
 */
export const probeFetch: ProbeFetch = async (url, init) => {
  const request: RequestInit = { redirect: init?.redirect ?? 'follow' }
  if (init?.method !== undefined) request.method = init.method
  if (init?.headers !== undefined) request.headers = init.headers
  if (init?.body !== undefined) request.body = init.body as BodyInit
  const response = await fetch(url, request)
  return {
    status: response.status,
    header: name => response.headers.get(name),
    text: () => response.text(),
  }
}

/**
 * Read the token out of an authenticated launch URL.
 *
 * A launcher writes the URL it printed to a file so local diagnostics can reach
 * the listener without a browser; this reads only the credential from it.
 * @param text - launch URL, with or without its query string.
 * @returns the token, or `null` when the URL carries none.
 */
export function launchTokenOf(text: string | null): string | null {
  if (text === null) return null
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const token = new URL(trimmed).searchParams.get('token')
      if (token !== null && token !== '') return token
    } catch {
      continue
    }
  }
  return null
}

/**
 * Read a launch token file, if the device has one.
 * @param path - absolute file path.
 * @returns the token, or `null` when the file is missing or carries none.
 */
export async function readLaunchToken(path: string | undefined): Promise<string | null> {
  if (path === undefined) return null
  try {
    return launchTokenOf(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Read the product version this build was released as.
 *
 * Every package in a release set carries the release version, so the switcher's
 * own manifest answers what the running build is; nothing reads the disk layout
 * to guess it.
 * @returns the version, or `''` when the manifest cannot be read.
 */
export async function ownVersion(): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : ''
  } catch {
    return ''
  }
}

/**
 * The path the running process was launched from.
 *
 * `process.argv[1]` is the launcher the unit started, which is what the gate
 * compares against the set root; a process with no script argument falls back to
 * the executable itself.
 * @returns the resolved path, or the raw argument when it cannot be resolved.
 */
export async function launchedFrom(): Promise<string> {
  const script = process.argv[1] ?? process.execPath
  try {
    return await realpath(script)
  } catch {
    return script
  }
}

export { activateUnit, type UnitActivationOptions } from './runtime.ts'

/**
 * Ask the service manager to restart one unit.
 * @param options - unit name, scope, and the injected command runner.
 * @throws Error with the manager's own stderr when the restart is refused.
 */
export async function restartUnit(options: {
  readonly unitName: string
  readonly scope: 'user' | 'system'
  readonly run: CommandRunner
}): Promise<void> {
  const scope = options.scope === 'user' ? ['--user'] : []
  const result = await options.run('systemctl', [...scope, 'restart', options.unitName])
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
    throw new Error(`restart ${options.unitName} failed: ${detail}`)
  }
}
