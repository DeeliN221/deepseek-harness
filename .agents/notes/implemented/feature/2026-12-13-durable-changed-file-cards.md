# Agent Note: Durable changed-file cards

Status: implemented

English | [中文](2026-12-13-durable-changed-file-cards.zh.md)

## Problem

The changed-files card a finished turn ends with — the [workspace changes deliverable](../../../../packages/deliverables/workspace-changes/README.md) — disappeared whenever the Host restarted: summaries lived only in Host memory, keyed by the announcing event's sequence, and the Web asked the Host for them. A conversation spanning a restart therefore showed cards for some turns and none for others, which made the card useless as the record of what a conversation changed. Restarts happen for ordinary reasons — deploying a fix, an operator restart — so the gap was routine, not exceptional.

## Decision

The `workspace/changes` event carries its summary. The turn number stays for projections; the summary adds the directory, the listed files with line counts and totals — not the snapshot ids, which address the Session's temporary directory. The Session log is the durable home, so the Web card renders from the events it already replays: no Host round-trip, no restart dependency, and the same card on another device.

Per-file comparisons, restores and undos still depend on the recording Host: they read snapshot objects and whole-file copies from the Session's temporary directory, which disposal and restarts remove. After a restart the card lists files and counts; opening a comparison reports it unavailable.

## Alternatives considered

**Read the persisted log on the Host.** The service has no Session object until a turn runs, so after a restart — before the next message — neither a summary nor a pending list could be built without teaching it to read storage directly. The browser already replays the log; deriving the card there needs no new storage path, no new service API, and stays correct on replayed sessions.

**Keep summaries in Host memory and add a durable side store.** A side store duplicates state the Session log already owns, needs its own cleanup on Session disposal, and would still disagree with replay on another device.

**Persist the acknowledgement too.** Appending a `reviewed` boundary event looked like it would survive a restart, but nothing reads it: the pending list is built from the recorder's in-memory records, which a new Host process does not have, so the marker would have been a claim without a reader. The acknowledgement stays in memory until the pending list itself is rebuilt from the log, which is the next piece of work.

**Aggregate every turn into the closing card.** The card's review link and comparisons are per turn, and the copy names the reviewed turn; folding earlier turns into it would make the label and the review target disagree. Every turn keeps its own card, which now survives restarts.

## Consequences

Session logs grow by the summary each turn: paths, counts and snapshot ids, bounded by `maxFiles` (500) and never file content. A deployment that composes workspace-changes out now loses the card entirely, because no event carries a summary.

A log recorded before this change carries only the turn number, so those turns keep no card; the change cannot backfill summaries it never recorded.

The pending list above the composer still depends on the Host's records, because accept, restore and undo act on file contents the Host holds. A restart keeps cards but not that list.

## Verification

`pnpm exec vitest run packages/deliverables/workspace-changes/tests packages/client/ui-deliverables/tests`: 280 tests passed. The Host spec asserts the event carries the summary the service serves, without its snapshot ids; the client spec asserts a closing turn keeps the summary its announcement carried, which is what the card falls back to when the Host no longer serves it.
