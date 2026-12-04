---
description: "Pin a systemd user unit at one release set and observe the restarted host through the same loopback surface a browser uses."
kind: "package-reference"
---

# @deepseek-ai/dsh-release-switcher

English | [中文](README.zh.md)

## Summary

Callers can repoint a DSH systemd user unit at another release set and then check that the host that came up is actually usable. The unit rewrite touches only the two directives that decide which build starts, and refuses a unit missing either one. The probe uses the loopback listener, the launch token, a real image upload, and the page's own preload list.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package

<a id="use-this-package"></a>

### Drive a switch

`systemdRuntime()` returns the runtime a switch transaction needs: activate, restart, probe, and a clock. The command runner and probe are injected, so nothing here requires a live service manager in a test.

```ts
import { systemdRuntime } from '@deepseek-ai/dsh-release-switcher'

const runtime = systemdRuntime({
  unitPath: '/etc/systemd/system/dsh.service',
  unitName: 'dsh',
  run: async () => ({ code: 0, stdout: '', stderr: '' }),
  probe: async () => ({
    version: '0.2.18',
    localPort401: true,
    processPath: '/opt/dsh/0.2.18/dsh',
    requiredPluginsActive: true,
    imageUploadOk: true,
    clientBundlesOk: true,
  }),
})
```

### Observe a restarted host

`createProbe()` fills a gate observation: anonymous requests must be refused, the launch token must exchange for a cookie, a real PNG must upload with dimensions, and every preload combo must answer 200.

### Carry a switch across the restart it causes

The process that answers a switch request cannot also report how the switch ended, so the transaction is split in three:

1. `applySwitch()` pins the unit at the target and restarts. A refusal at either step is recorded as a `failed` ledger entry instead of a restart.
2. `resumeOnStartup()` runs on every start that finds an intent. It judges what came up, and either commits, or rewrites the intent as a rollback and restarts again.
3. `createSelfProbe()` supplies that judgement from inside the restarted process: the loopback listener, the launch token the launcher wrote, a real upload, and the page's own preload list.

`activateUnit()` and `restartUnit()` are the two device effects both halves share, with the systemctl scope and command runner injected.

-----

## Understand the implementation

<a id="understand-the-implementation"></a>

Activation and restart are separate calls on purpose: "could not write the unit" is a refused switch, while "the new build did not come up" is a rollback. The unit is replaced by writing beside it and renaming within its own directory, so an interrupted write cannot leave a file that starts neither build.

-----

## Further Exploration

<a id="further-exploration"></a>

- [The unit rewrite](src/unit.ts) lists the two directives and why both matter.
- [The probe](src/probe.ts) explains why plugin state is read from the loader rather than over HTTP.
- [The driver](src/driver.ts) explains why a refused activation must not restart.
- [The startup pass](src/resume-boot.ts) explains who writes the ledger entry for each half.
- [The self probe](src/self-probe.ts) explains why every check fails inside the observation instead of rejecting.

-----

## Model Experience

None, as rewriting a systemd unit and observing the loopback listener contributes no model input.

#### KV Cache effect

None; nothing here modifies a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The unit must carry both pinning directives** — a unit without `Environment=DSH_BIN=` and `ConditionPathExists=` is refused rather than guessed at. Both `user` and `system` scopes are dispatched, but the process must be allowed to restart its own unit.
- **The self probe needs a launch token and a probe session** — `launchUrlFile` and `probeSessionId` are configuration, because a host that cannot prove its own web surface must not commit a switch.
- **A build that cannot start at all is not rolled back by this package** — the startup pass only runs once a process is up, so a crash loop needs a watchdog outside the process.
- **A crash between the ledger write and the intent clear can repeat one entry** — the two writes are adjacent awaits, and the intent carries no transaction id to deduplicate them.
- **A set is switched only when its launcher exists** — the activation verifies `<setRoot>/dsh-launch` before pinning, because a unit pinned at a set without one cannot start either build.
- **An undocumented install directory is accepted, an unlocatable running set is not** — the switch resolves each set's real directory from its descriptor, and refuses to start when the set named by the ledger is gone, because it would then have no rollback target.

### Dev Note

<a id="dev-note"></a>

The command runner, probe, and clock are all injected; tests assert the exact systemctl calls and the file left on disk.
