---
description: "A settings row that shows this device's release set, its rollback target, and the sets it could switch to."
kind: "package-library"
---

# @deepseek-ai/dsh-client-ui-settings-release

English | [中文](README.zh.md)

## Summary

Readers can see which release set the device runs, which set a one-step rollback would return to, and which sets are on disk with or without a verification stamp. The row names unusable sets and unreadable history lines instead of hiding them. It reads one authenticated status route and changes nothing.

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

- **Read-only** — switching restarts the process that renders this row, so it is driven from a queued intent in a later increment.
- **English and Chinese only** — other locales fall back to English copy.
- **Single device** — the cross-device comparison view is not part of this row.

### Dev Note

<a id="dev-note"></a>

The row keeps one reading state per mount and cancels the fetch when the settings page unmounts.
