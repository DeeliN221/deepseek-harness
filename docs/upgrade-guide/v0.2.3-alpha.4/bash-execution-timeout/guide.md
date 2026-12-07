---
kind: upgrade-guide
description: "Bash background jobs gain a total execution deadline and persistent timeout recovery limits, and custom shell providers must confirm managed-range release."
---

# Bash execution has a total deadline

English | [中文](guide.zh.md)

## Change

Explicit background Bash commands and foreground commands promoted to jobs previously had no total execution deadline. They now share `dsh-tool-bash`'s `executionTimeoutMs`, defaulting to 600000 ms, including preparation and foreground waiting. Promotion retains the remaining budget. Foreground execution without job-backed promotion uses the smaller of the resolved executor timeout and this budget; remote foreground calls retain their timeout-kill behavior without promotion.

Registered-job execution deadline expiries and ordinary foreground timeout results persist across reloads. Defaults permit one expiry per command/directory/environment and three cumulative expiries per admitted user request. Later Bash recovery is refused at either limit; unrelated non-Bash work can continue. Admitted messages with `source.kind: user` reset counts, but do not unblock a job whose stop remains unconfirmed. Foreground timeout results without a registered job contribute to these counts as well.

The Bash tool now requires `sessionProjections`. Custom `ShellProcess` providers must implement `waitForExit(): Promise<void>` to confirm an empty provider-managed range. Direct command `done` does not certify descendant release. Unconfirmed release retains `stopping` capacity and receives a persistent diagnostic; it must not trigger an overlapping restart. Execution-environment Bash also carries a target-local budget. `env.exec()` reclaims remaining managed process-group members after its direct child exits; helpers in that group cannot outlive the call. Confirmed cancellation reports “all managed process ranges stopped”. Escaped descendants remain outside that guarantee.

## Migration

1. Review the active `@deepseek-ai/dsh-tool-bash` row in your profile's `cordis.patch.yml` and selected overlays. Configure `executionTimeoutMs`, `maxTimeoutsPerCommand`, and `maxTimeoutsPerRequest` explicitly if their defaults do not fit your deployment. Values must be positive integers; the execution deadline must not exceed 2147483647 ms. Long builds, installs, migrations, downloads, and watcher/server processes may need a larger deployment budget or another execution method. A model's larger `timeoutMs` does not extend this deadline.
2. Review macOS overlays imposing a 180-second CPU limit or `promoteOnTimeout: false`. CPU time and wall-clock time are separate limits; either overlay can stop work before the new default. Keep an intentional restriction, or update the deployment overlay to enable promotion and use the intended total wall-clock budget. Do not assume upgrading changes local overrides.
3. For custom compositions, provide `@deepseek-ai/dsh-session-projection` alongside the Bash tool's existing services. For custom shell providers, implement `waitForExit()` using the subprocess provider's managed-range confirmation and propagate observation failures. Job producers must retain work with unconfirmed resource release rather than reporting it complete.
4. Verify in an isolated test composition with a short configured execution budget: a foreground wait can promote, promotion does not restart the budget, explicit background work reaches the same deadline, and a repeated expired command is refused. Confirm timeout notices identify partial output and release status. Diagnose unconfirmed work before submitting new input or starting further execution.
