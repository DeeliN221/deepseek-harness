# Persistence Change: `job/callback` Completion Lifecycle & `tool-jobs` Source `jobId`

## Summary

Adds required Session events `job/callback`, `job/callback-delivered`, and `job/callback-wake`, extends `MessageSourceMap['tool-jobs']` with optional `jobId`, and introduces the host-only Session projection `tool-jobs/callbacks` (`stateVersion: 6`) for durable completion-notice deduplication and wake budgeting in `@deepseek-ai/dsh-tool-jobs`.

## Persisted Types Changed

1. `SessionEventMap['job/callback']` (declared in `@deepseek-ai/dsh-tool-jobs`, registered in `KNOWN_SESSION_EVENT_TYPES`):
   - Required on read (`ignorable` is not set) because crash recovery and deduplication depend on `pending`, `delivered`, and `canceled` callback states.
   - Whole post-state payload per `jobId`:
     - `pending`: `{ jobId, owner, status: 'pending', message, deliveryMode, inline, held?, createdAt }`
     - `canceled`: `{ jobId, owner, status: 'canceled', messageId, reason, canceledAt }`
2. `MessageSourceMap['tool-jobs']` (declared in `@deepseek-ai/dsh-tool-jobs`):
   - Preserves `kind: 'tool-jobs'`, `form`, and `summary`.
   - Adds optional `readonly jobId?: JobId`.
3. `job/callback-delivered` records confirmed inbox delivery separately; `job/callback-wake` reserves one automatic wake and must flush before the driver starts. Required `job/callback-preparation-failed` records failed preparation before the terminal event; it does not guarantee that unpersisted output survived. A pending callback may persist a public job snapshot and producer output limit with held output for a bounded `job_output` after restart.
4. Required `job/callback-collection` stores a retry payload and exact tool call ID before collection commits; only the corresponding successful `tool/result` confirms delivery. The payload is capped by the producer's `outputLimitBytes` when present. Uncapped producers can persist their full retained read; this is session data with the same access and retention boundary as tool results. A false flush may still have written this intent, so it remains retryable after restart.
5. Host-only Session projection `'tool-jobs/callbacks'` (`stateVersion: 6`) folds callback and inbox events. An uncanceled claim of a message marked `source.kind === 'user'` resets the count. That source marker is not a proof of human provenance; some automated paths also use it. Historical logs without wake reservations start from zero; they cannot reconstruct pre-upgrade wakes.

## Compatibility & Rollback

- **Forward compatibility (new reader, 0.2.16 session logs):** Old logs without `job/callback` events project an empty callback map; old `user/message` entries with `source.kind === 'tool-jobs'` and without `jobId` are accepted.
- **Backward compatibility (0.2.16 reader, new session logs):** Fails closed when reading a log containing `job/callback`, because `job/callback` is a required event absent from 0.2.16 `KNOWN_SESSION_EVENT_TYPES`. Sessions written with `job/callback` cannot be opened by 0.2.16 readers.
