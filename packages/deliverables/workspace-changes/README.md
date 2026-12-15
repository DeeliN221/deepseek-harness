---
description: "Summarize each top-level turn's changed files from working-tree snapshots bracketing its tool calls and whole-file captures around file-tool edits, announce them with a workspace/changes Session event, and serve the summary and per-file comparisons while the Session lives; configuration, repository requirement, and coverage rules."
kind: "package-reference"
---

# @deepseek-ai/dsh-workspace-changes

English | [中文](README.zh.md)

## Summary

This plugin summarizes which files each top-level turn's own tool calls changed, with per-file line counts, and serves each listed file's before-and-after comparison. Working-tree snapshots bracket each tool call, so a path enters the turn only when one of its own tool calls changed it; paths moved only by a checkout update (HEAD moving during the window) stay out unless local work remains, and edits another process makes while the Session is idle are not attributed. Every file a file tool edits is copied whole before its first edit and observed after it, covering the files git does not; a path removed later in the turn keeps the content the last file-tool mutation left. Without a repository or git, only file-tool edits are listed. The Session log receives one `workspace/changes` event carrying the summary, so the Web changed-files card renders from the log after a Host restart; comparisons and restores stay on the recording Host.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The shipped Web bundle mounts this plugin. Mount it in any composition with the `subprocess` capability and a git executable on the Host:

```yaml
- name: '@deepseek-ai/dsh-workspace-changes'
  config:
    maxFiles: 50
```

| Field | Default | Meaning |
|---|---|---|
| `timeoutMs` | `3000` | Milliseconds one git command may run before the turn's record is abandoned |
| `outputMaxBytes` | `8388608` | Bytes of git output retained per command; a larger diff listing abandons the record |
| `maxFiles` | `50` | Maximum files carried by one summary; `total` still reports the complete count |
| `maxFileBytes` | `2097152` | Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison; a larger file gets no comparison, and one captured around a file-tool edit is also listed without counts |
| `diffTimeoutMs` | `100` | Milliseconds a line comparison may run before it degrades to whole-file replacement |

This plugin requires the `subprocess` and `fs` services. Every Session with a working directory and no subagent origin is recorded; subagent Sessions are not. Snapshots are written through a private index into a temporary object directory owned by the Session, with the repository's own object store attached as a read-only alternate; the repository's index, objects, work tree, and refs stay untouched, and the user's earlier uncommitted changes never enter a summary. Session disposal removes the directory. Nested repositories and submodules inside the working directory are recorded as gitlinks, so their internal changes do not appear. A working directory outside any git repository takes no snapshots. Without git — or, on macOS, with only the developer-tools stub at `/usr/bin/git` — no repository is located either, and the plugin logs that once. Either way the summary lists the file-tool edits alone, as described next, with the working directory as the workspace; shell edits are absent.

After a `write`, `edit`, `apply_patch`, or mutating `str_replace_editor` call resolves its target and obtains its mutation guard, the recorder copies that exact file before the mutation into the Session's temporary directory, once per path per turn, records the content each file-tool mutation observes after it, and reads the file again at record time when it still exists; the copies are named by the SHA-1 of their bytes, so identical content is stored once. This needs no git. Repository discovery and display paths follow the working directory the turn started in; file captures follow the operation's resolved target even after the Session changes directories. Paths the snapshots cover keep their git counts; the copies serve the other paths — files matching an ignore pattern, files outside the repository, and every file-tool edit when there is no snapshot — with counts from a line comparison of the two copies, so repeated edits to one file count once and a shell edit after a file-tool edit is included while the file still exists. A path gone at record time compares to the content the last file-tool mutation observed, so removing a worktree or branch after its changes were merged leaves the edit listed as a modification; a deletion the file tool observed stays a deletion. A path whose content is unchanged at record time is not listed. A copy larger than `maxFileBytes` is not stored: the file is listed with `oversized` and no counts, and a path whose both sides are that large is listed too, since unread content is never known to be unchanged. A path whose only difference is a missing final newline compares as unchanged, while git still counts that line. Files under `/tmp` or the platform temporary directory are excluded unless they lie inside the repository. Changes made only through shell commands outside the snapshot coverage are not recorded.

The recorder follows each Host move of the Session's directory: tool calls that run after a Session entered a worktree are snapshotted in that checkout and list paths relative to it, and an open turn keeps the directory it started in. Each file carries a durable `path` — relative to the working directory inside it, absolute elsewhere — and a `display` path used for ordering and labels: the relative path, a `../` path for repository files above the working directory, a `~` path under the home directory, otherwise the absolute path. Files sort by `display` in code-unit order, which lists parent and absolute paths before the working directory's own files. The `workspace/changes` event carries the turn number and the summary itself, so a reader rebuilds each turn's changed files from the Session log; `ctx.workspaceChanges.summary(sessionId, seq)` returns that summary while this Host can still answer, and is undefined once the Session is disposed or when this Host process never recorded it. `ctx.workspaceChanges.diff(sessionId, seq, index, signal)` compares the listed file at that index: hunks with three context lines from the two snapshot trees or the two copies, `binary` for a side git reported as binary or that holds a NUL byte, `oversized` for a side larger than `maxFileBytes`. A line comparison that runs longer than `diffTimeoutMs` degrades to one hunk replacing every line, marked `coarse`. `ctx.workspaceChanges.restore(sessionId, seq, indexes, options, signal)` writes the turn-start content back for the listed files it is asked for: a file the turn created is removed, a file the turn deleted is recreated, and a file whose content is no longer what the turn left behind was edited since, so it is kept instead of overwritten unless `options.force` is set. A file the turn renamed goes back to its old path with the turn-start content, and the path the turn left behind is removed; a path that holds another turn's content by now is kept instead of overwritten. It reports each selected file as `restored`, `kept`, or `unsupported`, the last for a refused binary side, a side beyond `maxFileBytes`, or content it cannot read; a file the turn left binary or oversized keeps no baseline to write back. `ctx.workspaceChanges.pending(sessionId)` merges every turn recorded since the last `acknowledge(sessionId)` into one list, one entry per path carrying the file-level change the window made — `added`, `deleted`, `moved`, or `modified`, with a path the window created and then removed dropped and a rename continuing the lineage of its old path, so a chain of renames stays one entry — taken from its earliest un-acknowledged turn-start content to its latest recorded content, so the accumulated changes can be reviewed at the end of the conversation instead of one turn at a time; `pendingDiff(sessionId, index, signal)` compares one such file; `acceptPending(sessionId, paths)` drops named files from the list without touching them, `restorePending(sessionId, indexes, options, signal)` writes their turn-start content back, putting a renamed path back at the earliest old path of the window, and `acknowledge` clears the list so the next recorded turn starts it over. Every successful restore keeps what it overwrote in memory for one undo: `ctx.workspaceChanges.undoRestore(sessionId, signal)` puts those paths back — one the restore created is removed again, one it rewrote gets its previous content, and a rename is put back on both ends — keeping a file edited since the restore instead of overwriting it and reporting the same `restored`, `kept`, and `unsupported` outcomes. The pending payload carries `undo: { available: true, files }` while such a batch exists — even once restoring every pending file emptied the list — and calling the undo consumes it, so a second call returns undefined. The Web client serves it as `POST /api/changes.pending.undo`, answering 404 once nothing is undoable. A conversation reopened after a Host restart therefore keeps every card a reader can rebuild from the log, while its earlier turns have no comparison and no restore. An acknowledgement appends a `reviewed` boundary event, so a restart also preserves which turns were already reviewed.

The intent listeners capture every add, update, delete, and move target of `apply_patch` after policy admission and before provider mutation; a move captures both ends. Review compares each path against its first baseline and lists net changes, including the completed effects of a stopped patch. Calls bound to a non-local tool environment are not captured, because they change that environment's files rather than the Session directory.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

One `TurnRecorder` per Session serializes its git work. `turn/start` locates the repository once per Session and creates the Session's temporary object directory. Each tool call's `tool/call` event queues a pre-change `add --all --ignore-errors` snapshot and `write-tree` (an unreadable file is skipped and reported through git's exit code 1, which the snapshot accepts); `tools/pre-execute` waits for that queue before the call runs, so no mutation precedes its snapshot. The call's `tool/result` queues a post-change snapshot, `diff-tree -r -M --numstat` and `--name-status` between the two snapshots, and HEAD-tree reads before and after; a path changed only because HEAD moved between the two snapshots (a pull, merge, or checkout run on the machine) is left out unless local work exists before or after the window. Each turn holds its own state object, so a record still running for an interrupted turn keeps that turn's files when the next turn starts; a tool call with no result by record time closes against a snapshot taken then. Every command runs with `GIT_OBJECT_DIRECTORY` pointing at the temporary directory and `GIT_ALTERNATE_OBJECT_DIRECTORIES` at the repository's objects, so committed content is read from the repository and new objects never land there. The filesystem's `fs/write-intent`, `fs/edit-intent`, and `fs/delete-intent` waterfalls delegate the guard decision, then queue and await the capture of the resolved target before mutation; `fs/observed` after a file-tool mutation records the content that mutation left for captured paths. `agent/turn-stopping` records inside the turn from the accumulated tool-call windows: synthetic before and after trees built from each lineage's first before and latest after snapshots are diffed with `diff-tree -r -M --numstat` and `--name-status`, `check-ignore` classifies captured paths inside the work tree, uncovered paths compare their copies, and the appended event carries the summary whose listed files' two content sources — a path in a snapshot tree or a copy — stay beside its sequence in Host memory. A comparison is computed when asked for: `ls-tree -l` locates and sizes a snapshot side and `cat-file blob` reads it under `maxFileBytes`, copies are read from disk, and both sides go through the same line comparison with its timeout. `turn/end` records again only when tool results settled after the last record attempt, which covers aborted, failed, and steered turns without repeating a failed attempt; an empty list after an earlier record supersedes it. The repository's index is only read.

Git runs through the `subprocess` capability with a scrubbed environment, `GIT_CONFIG_COUNT=0` (ambient indexed configuration is excluded because the credential scrub removes its key entries), `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, the configured timeout, and bounded output. A failing locate abandons that turn's record with a warning; a failed tool-call window warns and leaves that window's changes unrecorded, and the next turn starts afresh. Session disposal and plugin disposal abort queued work, forget the summaries, and remove the temporary directory.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Web deliverables](../../client/ui-deliverables/README.md) — the changed-files card that reads the served summary and opens its files.
- [Subprocess capability](../../subprocess/README.md) — the seam git runs through.
- [historical Turn changed-files card decision](../../../.agents/notes/archived/feature/2026-09-11-turn-changed-files-card.md) — snapshot design, coverage rules, the deferred shadow repository, and rejected alternatives.

<a id="model-experience"></a>
## Model Experience

None, as the recorder appends a log-only `workspace/changes` event that only clients read and registers nothing model-facing.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The Session event retains the summary and up to 768 unique, nonblank added lines as line numbers and SHA-256 digests of the path, position and text. This evidence is deleted with the Session. A digest can confirm a guess about predictable text. Files outside the turn directory and incomplete comparisons contribute no evidence. Snapshot trees and captured copies expire with the recording Session on this Host.
- Two git features still write into the repository's own git directory during a snapshot: `core.splitIndex` writes `sharedindex.*` files, and git-lfs runs its clean filter on changed files and stores their objects under `.git/lfs`.
- git 2.13 or later is required for `rev-parse --absolute-git-dir`; an unsupported repository format or another git failure abandons the turn with a warning rather than being treated as a plain directory.
- The first snapshot of a Session writes every untracked, non-ignored file of the work tree into the Session's temporary directory; a repository without a `.gitignore` that carries large build outputs costs that much temporary space until the Session is disposed.
- Changes another writer makes to the shared checkout inside one of this Session's tool-call windows are attributed to that turn; changes made while the Session is idle are not. A path changed only by a checkout update inside a window is excluded unless local work exists before or after it.
- Changes made by this Session's background job after the tool call that started it returns, while no later tool call of the turn runs, are not attributed to the turn.
- A working directory outside any git repository lists file-tool edits only, so shell edits are missing from its card; a shadow repository under the Harness home is deferred until its exclude rules can replace a missing `.gitignore` reliably.
- Outside snapshot coverage only paths a file tool names are captured: a file only a shell command changes there is absent, and a file both changed before its first file-tool call is compared from that call onward.
- Every file-tool edit copies its whole file once per turn, up to `maxFileBytes`, even for paths the snapshots also cover; the copies go with the Session's temporary directory.
- A comparison serves the listed file's complete text to the client, including ignored files, repository files above the working directory, and files outside the workspace; the summary route serves only paths, counts, and the directory the turn started in. A deployment that must keep such content on the Host composes this plugin out.
- A comparison that degrades to whole-file replacement carries every line of both sides, up to twice `maxFileBytes`.
- Windows paths keep native separators in `path`; `display` is always slash-separated.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
