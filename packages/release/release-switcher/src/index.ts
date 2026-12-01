/** Host-side runtime that pins a systemd user unit at one release set. @module @deepseek-ai/dsh-release-switcher */

export { assertPinned, readPin, rewriteUnit } from './unit.ts'
export type { UnitPin } from './unit.ts'
export { systemdRuntime } from './runtime.ts'
export type { CommandResult, CommandRunner, SystemdRuntimeOptions } from './runtime.ts'
export { createProbe } from './probe.ts'
export type { ProbeFetch, ProbeOptions, ProbeResponse } from './probe.ts'
export { default, Config } from './plugin.ts'
export type { ReleaseSwitcherConfig } from './plugin.ts'
export { ReleaseSwitcher } from './plugin.ts'
