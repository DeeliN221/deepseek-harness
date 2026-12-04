/** Release-set identity types shared by the switcher host, the panel, and the ledger. @module @deepseek-ai/dsh-release-ledger */

/** One pinned package inside a release set. */
export interface PluginPin {
  /** Package name exactly as its manifest declares it. */
  readonly name: string
  /** Package version exactly as its manifest declares it. */
  readonly version: string
  /** Lowercase hexadecimal sha256 of the installed package bytes. */
  readonly sha256: string
}

/**
 * A reproducible, verifiable unit of switching.
 *
 * A set is the GitHub Release artifact (core plus its install closure) together
 * with the profile snapshot it was validated against. Switching only the core
 * leaves the mutable profile behind, which is how a device ends up running a
 * new core against an older plugin roster; the set exists so both halves move
 * together or not at all.
 */
export interface ReleaseSet {
  /** Stable identity: `<version>-<sourceCommit[:8]>-<profileSha256[:8]>`. */
  readonly id: string
  /** Product version the artifact declares. */
  readonly version: string
  /** Commit the artifact was built from. */
  readonly sourceCommit: string
  /** sha256 of the release artifact's `release-manifest.json`. */
  readonly manifestSha256: string
  /** sha256 over the ordered `{ path, content }` pairs of the profile snapshot. */
  readonly profileSha256: string
  /** Every package the set contains, sorted by name. */
  readonly plugins: readonly PluginPin[]
}

/**
 * The device-local filter over a set's roster.
 *
 * A device may only remove packages; it may never introduce one that the set
 * does not carry. Anything outside the set is drift, not a local choice.
 */
export interface DeviceAllowlist {
  /** Packages this device loads. Must be a subset of the set's roster. */
  readonly plugins: readonly string[]
}

/** Observable facts a switch is judged by, captured after the restart. */
export interface HealthGateObservation {
  /** `--version` the new process reports. */
  readonly version: string
  /** Whether the loopback root path answered 401 without credentials. */
  readonly localPort401: boolean
  /** Executable path the running process actually came from. */
  readonly processPath: string
  /** Whether every required plugin reached a settled state. */
  readonly requiredPluginsActive: boolean
  /** Whether a real 2x2 PNG upload returned `ok:true` with pixel dimensions. */
  readonly imageUploadOk: boolean
  /** Whether every client bundle combo answered 200 at the current revision. */
  readonly clientBundlesOk: boolean
}

/** Who asked for the switch. */
export type SwitchActor = 'ui' | 'cli' | 'auto-rollback'

/** How a switch ended. */
export type SwitchResult = 'committed' | 'rolled-back' | 'failed'

/** One appended line of the switch ledger. */
export interface LedgerEntry {
  /** ISO 8601 instant the entry was written. */
  readonly ts: string
  /** Device the switch ran on. */
  readonly device: string
  /** Set the device runs after this entry. */
  readonly releaseSetId: string
  /** Set the device ran before this entry, or `null` on a first switch. */
  readonly fromReleaseSetId: string | null
  /** Who initiated the switch. */
  readonly actor: SwitchActor
  /** sha256 of the artifact manifest this switch installed. */
  readonly manifestSha256: string
  /** sha256 of the profile snapshot this switch installed. */
  readonly profileSha256: string
  /** Set packages removed by this device's allowlist. */
  readonly filteredPlugins: readonly string[]
  /** The gate observation the result was derived from. */
  readonly healthGate: HealthGateObservation
  /** Outcome of the switch. */
  readonly result: SwitchResult
  /** Set the device was left on after a rollback, or `null`. */
  readonly rollbackTo: string | null
  /** Wall-clock duration of the switch, in milliseconds. */
  readonly durationMs: number
  /** Path to the captured switch log, or `null` when none was written. */
  readonly logPath: string | null
}
