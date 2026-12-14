# Agent Note: Changed files as a directory tree

Status: implemented

English | [中文](2026-12-14-changed-files-tree.zh.md)

## Problem

The changed-files card listed one flat row per file, ordered by display path. That order only groups siblings by accident: `config/design-token` and `config/launch-plan.yaml` sit next to `src/index.ts`, and a turn touching a worktree or any deep prefix repeats the whole prefix on every row. The reader has to re-derive which files belong to one directory before judging what the turn did, and the monospace counts column ends up separated from the file it describes by 60 characters of path.

## Decision

- `changed-files-tree.ts` builds the tree from the summary's display paths, which already carry the relative, `../`, `~`, and absolute forms. Directories lead their level and peers keep display order, so a file cannot be separated from the directory it is judged against.
- A directory whose only child is a directory is joined into one row (`~/dsh/worktrees/x/packages/api`). Deep prefixes therefore cost one row instead of one per level, which is what keeps the tree shorter than the list it replaces.
- Directory rows carry the number of files below them, fold and unfold their children on click, and expose `aria-expanded`; file rows keep their name, counts, preview, and review opener. Each directory exposes its display path as its accessible name.
- The existing fold keeps its contract: it counts file rows only, so four files show before it and directory rows never spend that budget. `changedFilesRows` reports whether anything stayed out; the bottom control lifts or restores the whole fold, and a directory the reader folded reopens with it.

## Alternatives considered

- **Keep the flat list and sort by directory.** Rejected: it groups siblings only when the sort is read carefully, and it repeats long prefixes on every row.
- **Fold directories automatically by subtree size.** Rejected: a directory that hides half its files while looking expanded misstates what the card shows; a directory is folded only when the reader folds it or the row budget stops before it.
- **A full ARIA tree widget with roving tabindex and arrow-key navigation.** Rejected: the card is a summary at the end of a message; it keeps list rows and buttons, which is what the review dock above the composer already does.
- **Render nested `ul` elements.** Rejected: rows stay flat with an explicit indent, so folding is one set membership rather than a rebuild of the markup.

## Consequences

- A card's rows are no longer one per file: directory rows appear between them, and the web e2e's recorded ARIA snapshot and row/indent geometry were refreshed accordingly.
- The fold budget applies to file rows alone. A turn whose files all sit in one directory shows that directory and its first four files, which is what the flat list showed before.
- The tree is derived from the summary in the component; nothing about it enters the Session log or the Host, so a recorded turn renders the same tree after a restart.

## Verification

`tests/changed-files-tree.spec.ts` covers grouping, chain joining, the display forms, the budget, and the folded directory; `tests/deliverables.client.spec.tsx` covers the rendered tree, per-directory folding, the bottom control, and the review opener; `apps/web/tests/changed-files-turn.e2e.ts` replays a recorded turn and asserts the tree's row count and indents. Typecheck, oxlint, and `verify-client-ui-i18n` pass unchanged.
