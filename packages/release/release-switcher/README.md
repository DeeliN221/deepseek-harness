---
description: "Pin a systemd user unit at one release set and observe the restarted host through the same loopback surface a browser uses."
kind: "package-library"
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

const runtime = systemdRuntime({ unitPath, unitName: 'dsh', run, probe })
```

### Observe a restarted host

`createProbe()` fills a gate observation: anonymous requests must be refused, the launch token must exchange for a cookie, a real PNG must upload with dimensions, and every preload combo must answer 200.

-----

## Understand the implementation

<a id="understand-the-implementation"></a>

Activation and restart are separate calls on purpose: "could not write the unit" is a refused switch, while "the new build did not come up" is a rollback. The unit is replaced by writing beside it and renaming within its own directory, so an interrupted write cannot leave a file that starts neither build.

-----

## Further Exploration

<a id="further-exploration"></a>

- [The unit rewrite](src/unit.ts) lists the two directives and why both matter.
- [The probe](src/probe.ts) explains why plugin state is read from the loader rather than over HTTP.

-----

## Model Experience

None, as rewriting a systemd unit and observing the loopback listener contributes no model input.

#### KV Cache effect

None; nothing here modifies a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Only the user unit is handled** — a system-wide unit or a container restart is out of scope.
- **The probe needs a launch token** — how the host obtains it is the caller's concern.
- **The upload probe writes one throwaway session** — it is removed by the caller, not by this package.

### Dev Note

<a id="dev-note"></a>

The command runner, probe, and clock are all injected; tests assert the exact systemctl calls and the file left on disk.
