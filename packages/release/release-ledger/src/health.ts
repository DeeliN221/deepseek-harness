/** Judging a finished switch from what the new process actually shows. @module @deepseek-ai/dsh-release-ledger/health */

import type { HealthGateObservation, ReleaseSet } from './types.ts'

/** One criterion and whether the observation satisfied it. */
export interface GateCheck {
  /** Stable identifier other tooling can key on. */
  readonly id: 'version' | 'localPort401' | 'processPath' | 'requiredPluginsActive' | 'imageUploadOk' | 'clientBundlesOk'
  /** Whether the observation satisfied the criterion. */
  readonly ok: boolean
  /** What was expected and what was seen, in one sentence. */
  readonly detail: string
}

/** Outcome of judging one observation. */
export interface GateVerdict {
  /** Whether every criterion held. */
  readonly pass: boolean
  /** Every criterion, in a fixed order, so two runs read alike. */
  readonly checks: readonly GateCheck[]
  /** Only the criteria that failed. */
  readonly failures: readonly GateCheck[]
}

/**
 * Decide whether a switch may be committed.
 *
 * Every criterion runs even after one fails, because the rollback report is
 * more useful naming all of them at once than the first one hit. The upload
 * criterion is the one that separates a running host from a usable one: a
 * build can pass version, port, and process checks and still fail every image
 * upload, which is how a broken release previously shipped green.
 * @param set - the set that was switched to.
 * @param observation - what the running process reported after the restart.
 * @param setRoot - directory the set is installed under; the process must run from inside it.
 * @returns the verdict, with every criterion accounted for.
 */
export function evaluateGate(
  set: ReleaseSet,
  observation: HealthGateObservation,
  setRoot: string,
): GateVerdict {
  const root = setRoot.endsWith('/') ? setRoot : `${setRoot}/`
  const checks: readonly GateCheck[] = [
    {
      id: 'version',
      ok: observation.version === set.version,
      detail: `expected ${set.version}, saw ${observation.version}`,
    },
    {
      id: 'localPort401',
      ok: observation.localPort401,
      detail: observation.localPort401 ? 'loopback root answered 401' : 'loopback root did not answer 401 without credentials',
    },
    {
      id: 'processPath',
      ok: observation.processPath.startsWith(root),
      detail: `expected a process under ${root}, saw ${observation.processPath}`,
    },
    {
      id: 'requiredPluginsActive',
      ok: observation.requiredPluginsActive,
      detail: observation.requiredPluginsActive ? 'every required plugin settled' : 'a required plugin did not activate',
    },
    {
      id: 'imageUploadOk',
      ok: observation.imageUploadOk,
      detail: observation.imageUploadOk ? 'a real PNG upload round-tripped' : 'a real PNG upload did not round-trip',
    },
    {
      id: 'clientBundlesOk',
      ok: observation.clientBundlesOk,
      detail: observation.clientBundlesOk ? 'every client bundle answered 200' : 'a client bundle did not answer 200',
    },
  ]
  const failures = checks.filter(check => !check.ok)
  return { pass: failures.length === 0, checks, failures }
}

/**
 * Report a verdict as one line, naming every failed criterion.
 * @param verdict - the verdict to render.
 * @returns a single sentence suitable for a ledger entry or a panel row.
 */
export function describeVerdict(verdict: GateVerdict): string {
  if (verdict.pass) return 'health gate passed'
  return `health gate failed: ${verdict.failures.map(check => `${check.id} (${check.detail})`).join('; ')}`
}
