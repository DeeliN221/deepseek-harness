---
description: "A settings row that shows this device's release set, its rollback target, and the sets it could switch to."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-release

English | [中文](README.zh.md)

## Summary

Readers can see which release set the device runs, which set a one-step rollback would return to, and which sets are on disk with or without a verification stamp. The row names unusable sets and unreadable history lines instead of hiding them. It reads one authenticated status route, and asks for a switch through the one route that restarts the host.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

## Use this package

### Read the position

Mount the plugin in a web profile beside the settings page; it registers one row into `settings.general.item` and fetches `api/release/status` when the row first renders.

### What the row shows

Running set and its identity, the rollback target, up to five sets with a verified stamp, every directory that is not a usable set, and every ledger line that could not be parsed.

### Switching

Each non-current set carries a switch action, and the rollback target gets one of its own. Both ask for confirmation first, because a switch restarts DSH and interrupts running sessions. After the 202 the row polls the status route while the host restarts, and reports whether DSH came back on the target or on the set it started from.

-----

## Understand the implementation

The row renders a failed read as an error rather than an empty list. A device whose ledger cannot be read is exactly the case where "no versions here" would be a lie, and the panel exists to make drift visible.

-----

## Further Exploration

- [The row](src/client/ReleaseRow.tsx) lists the reading states.
- [The status route](../../release/release-switcher/src/http-route.ts): see the host package that serves it.

-----

## Model Experience

None, as reading a release position contributes no model input.

#### KV Cache effect

None; nothing here modifies a model request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The switch is not reversible from this row once it commits** — rolling back is a second switch, and its own confirmation.
- **A switch that never comes back is reported, not retried** — the row stops polling after ninety seconds and points at the service.
- **Copy ships in the eight shipped locales** — any other language falls back to English.
- **Single device** — the cross-device comparison view is not part of this row.

### Dev Note

<a id="dev-note"></a>

The row keeps one reading state per mount and cancels the fetch when the settings page unmounts.
