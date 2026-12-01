---
description: "Identity, profile digests, device allowlist subsets, and the switch ledger that let two DSH installs prove they run the same release set."
kind: "package-reference"
---

# @deepseek-ai/dsh-release-ledger

English | [中文](README.zh.md)

## Summary

Callers can name a release set, digest a profile snapshot, decide which packages a device actually loads, build a set from an artifact, judge a finished switch, and read the switch history. Two devices agree exactly when their set identity matches and their allowlists differ only by what each one drops. Everything here is pure logic: file contents arrive as strings, host effects arrive as injected functions.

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

### Name and compare a set

`releaseSetId()` joins the product version with short prefixes of the source commit and the profile digest, so a reader compares two devices by eye instead of by diffing manifests.

```ts
import { releaseSetId } from '@deepseek-ai/dsh-release-ledger'

const id = releaseSetId('0.2.18', sourceCommit, profileSha256)
```

### Filter a roster without inventing plugins

`admittedPlugins()` returns the packages a device loads, in roster order; `filteredPlugins()` names what it drops. An allowlist that admits a package the set does not carry throws, because that is drift rather than a local choice.

### Record a switch

`performSwitch()` activates a set, restarts, observes, and points back at the previous set when the observation fails. Every attempt appends one entry through `appendEntry()`; `currentSet()` and `previousSet()` derive both positions from that history rather than from separately stored state.

-----

## Understand the implementation

<a id="understand-the-implementation"></a>

The evaluation order is the design. `evaluateGate()` runs all six checks even after one fails, so a rollback report names everything that was wrong at once; `effectiveSet()` reads an outcome rather than a target, so a failed switch cannot be mistaken for a committed one. `materializeSet()` writes a set once and verifies it through `loadSet()`, which rejects a manifest digest that does not match the bytes present.

-----

## Further Exploration

<a id="further-exploration"></a>

- [The switch transaction](src/switch.ts) explains why activation and restart are separate steps.
- [The inventory](src/inventory.ts) explains what makes a directory refuse to be a set.

-----

## Model Experience

None, as release bookkeeping over file digests contributes no model input.

#### KV Cache effect

None; nothing here modifies a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A rollback restores the process, not the world** — pointing back and restarting proves the previous set's host comes up again, not that data written by the new set is readable.
- **`link:` dependencies are outside the digest** — a set records the profile files, not the contents of directories a profile links to; those must be collected or marked unmanaged.
- **Materializing copies bytes without re-verifying each tarball** — the roster carries the artifact's own digests for comparison; re-hashing every payload is deferred.

### Dev Note

<a id="dev-note"></a>

Tests pin the clock, fail the second restart, and script the probe, so every branch of the transaction is exercised without touching a real host.
