# Agent Note: Accumulated file-level review and restore

Status: implemented

English | [中文](2026-12-04-accumulated-file-review.zh.md)

## Problem

The workspace-changes recorder already summarized each top-level turn's changed files and served a per-file comparison, and the changed-files card showed them one turn at a time. A session that runs ten turns leaves ten cards, so reviewing means scrolling back through the conversation, and nothing in the product undoes a turn's changes. Line-level differences are already git's job; the missing surface is the file-level fact — what was added, removed, moved, or edited — with a way to keep or drop each of those facts.

## Decision

- `workspaceChanges.restore(sessionId, seq, indexes, options, signal)` writes a recorded turn's turn-start content back. A file the turn created is removed, a file it deleted is recreated, and a file whose content is no longer what the turn left behind was edited since, so it is kept instead of overwritten unless `options.force` is set.
- `workspaceChanges.pending(sessionId)` merges every turn recorded since the last `acknowledge` or `acceptPending` into one list carrying the window's file-level change (`added`, `deleted`, `moved`, `modified`) per path; a path the window created and then removed is dropped. Each entry compares from its earliest un-acknowledged turn-start content to its latest recorded content, so intermediate states never appear. `pendingDiff`, `acceptPending`, `restorePending`, and `acknowledge` complete the surface.
- Acceptance is per path and stays in force until a later turn changes the path again, which is what lets a reader approve one subtree and leave the rest for later.
- The deliverables routes serve these operations as `changes.pending`, `changes.pending.diff`, `changes.pending.accept`, `changes.pending.restore`, and `changes.acknowledge`.
- The `ui-deliverables` dock entry above the composer renders the list as a collapsible file tree: directory rows carry a chevron, a folder icon, and the number of files below them; file rows carry their file-level status. Clicking a file toggles its selection and clicking a directory name selects every file below it; the bar then offers accept or revert for the selection and keeps accept-all and mark-reviewed otherwise.

## Alternatives considered

- **Keep the review per turn.** Rejected: the reader would still walk the conversation backwards to find un-reviewed work, which is the problem the accumulated list solves.
- **Render line diffs in the review surface.** Rejected: git already records them, and repeating them here duplicates a record the reader can get from the repository.
- **Only a whole-session acknowledgement.** Rejected: approving one directory would clear changes the reader never looked at.

## Consequences

- A reader reviews once, at the end of the conversation, and approves or reverts whole files or directories; intermediate states of one path never surface, and a path accepted once stays accepted until a later turn changes it.
- Restore can overwrite nothing the reader changed: a file whose content moved after its last turn is kept and reported as `kept` unless the caller forces it.
- The pending list, its comparisons, and the actions live only as long as the Session in this Host process, like the per-turn summaries they merge; a conversation reopened after a restart has neither the list nor the ability to restore its earlier turns.
- The extra `--name-status` comparison costs one more git invocation per recorded turn, which the recorded timings keep well under a tenth of a second.

## Verification

The recorder and route tests cover the merge, the net-zero drop, the rename status, per-path acceptance, and restore; the dock spec drives the component directly through its props. Recorded performance on this repository: a warm checkpoint costs about 85 ms and a single-file restore about 18 ms.
