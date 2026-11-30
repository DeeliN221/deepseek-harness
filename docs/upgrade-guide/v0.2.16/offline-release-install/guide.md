---
kind: upgrade-guide
description: GitHub Release installation uses its bundled product graph and installer instead of resolving a directory of package archives with npm.
---

# Install the complete Release artifact offline

English | [中文](guide.zh.md)

## Change

The product artifact includes a frozen dependency graph, all selected payloads and a standalone JavaScript installer. Its manifest uses schema version 2. Package identities include peer contexts, so one name can occur at multiple versions or contexts. The release manifest names each payload by its graph identity and hash; `publish-order.txt` remains the family publication list and is not the product installer.

The installer verifies bundled bytes and creates package links entirely inside a fresh installation root. It does not access a registry, use an existing npm cache, execute package lifecycle scripts or replace production configuration. The manifest remains `selfContained: false` until real startup evidence matches the exact product graph. Each target records material verification separately from startup; a null startup record means that target has not been run.

## Migration

1. Download the complete Release archive and its checksum/manifest assets. Preserve its payload directories, product graph and JavaScript installer; copying only the top-level package archives is insufficient.
2. Verify the published checksums, then run `node offline-install.mjs <artifact-directory> <new-empty-installation-root> <declared-target-id>`. Read the target ID from the graph; do not substitute another architecture or libc.
3. Run the installed `dsh web` against a separate empty harness home before switching a service. Confirm the installed executable path and version, the local unauthenticated HTTP 401, and settled required-plugin activation. A version string alone does not validate startup.
4. Keep the previous runtime and production data until the release owner approves the switch. The installer does not modify service definitions or launchers.
