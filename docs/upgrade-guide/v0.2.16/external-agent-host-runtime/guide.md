---
kind: upgrade-guide
description: "External ACP drivers obtain their registration scope and event dispatcher from the Host factory."
---

# External ACP drivers use the Host runtime

English | [中文](guide.zh.md)

## Change

External ACP driver constructors receive `AgentDriverInput.runtime`. Its scope and event operations belong to the Host, so driver registrations remain attached to the correct agent even when the plugin has a separate installation of the core packages. Constructing these operations from the plugin's own package copies can register prompt sections globally and fail when a second ACP agent is created.

The updated ACP plugin requires this runtime capability and rejects driver creation when the Host does not provide it. Update the Host and ACP plugin together. Existing Session data and native LLM drivers do not need conversion.

## Migration

1. Install a matched released Host and ACP plugin. Keep the previous matched pair as the rollback point; installing only the updated plugin on an older Host leaves ACP creation unavailable.
2. For a separately maintained driver, use `input.runtime.createScope(this)` and `input.runtime.agentEvents(this)` in its constructor. Return the created scope as the driver's `scope`. Remove plugin-owned scope and event factories from its construction dependencies; keep unrelated message and stream helpers unchanged. See the [driver input contract](../../../../packages/core/agent/src/runtime-types.ts).
3. In an isolated Host, keep two ACP agents alive at once, then dispose and recreate one. Confirm each has its own file-reference prompt, tools and event listeners, and that registering a name twice in one scope still throws.
