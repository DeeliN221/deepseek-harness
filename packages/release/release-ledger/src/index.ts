/** Release-set identity, device allowlists, profile digests, and the switch ledger. @module @deepseek-ai/dsh-release-ledger */

export { profileDigest, sha256Hex } from './digest.ts'
export { ARTIFACT_MANIFEST, SET_DESCRIPTOR, discoverSets, loadSet } from './inventory.ts'
export type { Inventory, RejectedSet } from './inventory.ts'
export { describeVerdict, evaluateGate } from './health.ts'
export type { GateCheck, GateVerdict } from './health.ts'
export { admittedPlugins, describeDivergence, filteredPlugins, releaseSetId, rosterOf } from './release-set.ts'
export { artifactTarballs, materializeSet, PROFILE_FILES } from './materialize.ts'
export type { MaterializeOptions } from './materialize.ts'
export { releaseStatus } from './status.ts'
export type { ReleaseStatus, SetListing } from './status.ts'
export { performSwitch } from './switch.ts'
export type { SwitchOutcome, SwitchPlan, SwitchRuntime, SwitchTarget } from './switch.ts'
export { appendEntry, currentSet, effectiveSet, latestFor, previousSet, readLedger } from './ledger.ts'
export type { LedgerContents } from './ledger.ts'
export type {
  DeviceAllowlist,
  HealthGateObservation,
  LedgerEntry,
  PluginPin,
  ReleaseSet,
  SwitchActor,
  SwitchResult,
} from './types.ts'
