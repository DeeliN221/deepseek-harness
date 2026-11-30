# Persistence Change: `job/callback` Completion Lifecycle & `tool-jobs` Source `jobId`

## Summary

Adds the required Session event `job/callback` (whole post-state per `jobId`), extends `MessageSourceMap['tool-jobs']` with optional `jobId`, and introduces the host-only Session projection `tool-jobs/callbacks` (`stateVersion: 1`) for durable completion-notice deduplication and recovery in `@deepseek-ai/dsh-tool-jobs`.

## Persisted Types Changed

1. `SessionEventMap['job/callback']` (declared in `@deepseek-ai/dsh-tool-jobs`, registered in `KNOWN_SESSION_EVENT_TYPES`):
   - Required on read (`ignorable` is not set) because crash recovery and deduplication depend on `pending`, `delivered`, and `canceled` callback states.
   - Whole post-state payload per `jobId`:
     - `pending`: `{ jobId, owner, status: 'pending', message, deliveryMode, inline, held?, createdAt }`
     - `delivered`: `{ jobId, owner, status: 'delivered', messageId, deliveryMode, held?, deliveredAt }`
     - `canceled`: `{ jobId, owner, status: 'canceled', messageId, reason, canceledAt }`
2. `MessageSourceMap['tool-jobs']` (declared in `@deepseek-ai/dsh-tool-jobs`):
   - Preserves `kind: 'tool-jobs'`, `form`, and `summary`.
   - Adds optional `readonly jobId?: JobId`.
3. Host-only Session projection `'tool-jobs/callbacks'` (`stateVersion: 1`):
   - Folds `'job/callback'`, `'agent/inbox/spliced'`, and `'user/message'` (`source.kind === 'tool-jobs'`).

## Compatibility & Rollback

- **Forward compatibility (new reader, 0.2.16 session logs):** Old logs without `job/callback` events project an empty callback map; old `user/message` entries with `source.kind === 'tool-jobs'` and without `jobId` are accepted.
- **Backward compatibility (0.2.16 reader, new session logs):** Fails closed when reading a log containing `job/callback`, because `job/callback` is a required event absent from 0.2.16 `KNOWN_SESSION_EVENT_TYPES`. Sessions written with `job/callback` cannot be opened by 0.2.16 readers.
