---
kind: upgrade-guide
description: "Move the default Bash execution deadline to search-only commands and migrate explicit all-command limits when needed."
---

# Bash search execution deadline

English | [中文](guide.zh.md)

## Change

The default 600-second total execution limit now applies to recognized search-only commands. Other background and promoted commands run until completion or cancellation unless the deployment explicitly configures `executionTimeoutMs`. Search recovery limits restrict subsequent searches, while unconfirmed execution resource release continues to prevent more Bash commands.

## Migration

1. Review the effective `@deepseek-ai/dsh-tool-bash` configuration in the active profile's `cordis.patch.yml` and overlays. If the existing `executionTimeoutMs: 600000` was intended to bound searches, replace it with `scanExecutionTimeoutMs: 600000`. Omit `executionTimeoutMs` to allow regular jobs to run longer. Keep it when all commands require a deployment-wide limit.
2. Use background execution for long-running development, build, and test commands. Foreground-only execution and remote foreground calls retain their resolved timeout behavior. The tool's active `run_in_background` parameter description states the effective search and general limits.
