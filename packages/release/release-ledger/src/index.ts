/** Release-set identity, device allowlists, profile digests, and the switch ledger. @module @deepseek-ai/dsh-release-ledger */

export { profileDigest, sha256Hex } from './digest.ts'
export { admittedPlugins, describeDivergence, filteredPlugins, releaseSetId, rosterOf } from './release-set.ts'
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
