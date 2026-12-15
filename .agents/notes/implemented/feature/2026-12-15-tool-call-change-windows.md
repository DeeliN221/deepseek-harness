# Agent Note: Tool-call change windows

Status: implemented

English | [中文](2026-12-15-tool-call-change-windows.zh.md)

## Problem

The changed-files card attributed every working-tree difference between `turn/start` and the turn's end to that turn. In a checkout shared by several conversations, a fast-forward pull or another session's edits made while this Session was generating a response or waiting appeared in this Session's summary; a turn whose edits lived in a worktree that was merged elsewhere and then removed was reported as deleting those files, because its last capture read the removed path.

## Decision

The [workspace-changes recorder](../../../../packages/deliverables/workspace-changes/README.md) brackets each tool call with pre-change and post-change working-tree snapshots. A repository-covered path enters the turn's summary only when a window's two snapshots differ for it, and the summary compares each lineage's first before content with its latest after content through synthetic before and after trees. A path changed only because HEAD moved inside a window (a pull, merge, or checkout another process ran) is left out unless local work exists before or after the window.

For paths outside snapshot coverage, the recorder keeps the content observed after each file-tool mutation. A path gone at record time compares against that last observed content, so removing a worktree or branch after its changes were merged leaves the edit as a modification; a deletion the file tool observed stays a deletion.

## Alternatives considered

**Keep turn-start and turn-end snapshots.** Rejected: the window spans model generation and idle time, so every other writer on the shared checkout leaks into the turn.

**List only file-tool targets.** Rejected: shell edits to repository files would disappear from the card, which is the coverage the snapshots exist for.

**Attribute working-tree writes by process tracing or a filesystem watcher.** Rejected for now: no portable mechanism exists across the supported hosts, and the shared-window case stays documented as a limitation.

## Consequences

A turn costs two snapshots plus two HEAD reads per local tool call, and record time builds two synthetic trees from the tracked lineages. Another writer changing the shared checkout inside one of this Session's tool-call windows is still attributed to the turn; changes while the Session is idle are not. Background-job writes after the spawning tool call returns, while no later tool call runs, are not attributed.

## Verification

`pnpm exec vitest run packages/deliverables/workspace-changes/tests` covers idle-writer exclusion, a HEAD move inside a tool window, and a file-tool edit whose directory is removed after the edit; the same suite covers restores, pending review, and undo over the synthetic content trees.
