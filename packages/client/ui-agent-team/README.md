---
description: "Inspect the shared task board in the Web Session panel's Shared tasks section."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-agent-team

English | [中文](README.zh.md)

## Summary

This package adds the Shared tasks section to the Session panel, between Subagents and Background jobs. Host projection frames keep task state current without a refresh control. Ordinary subagent navigation owns the member list and teammate conversations. The Web bundle loads this package; it adds no model-facing input.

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

Open the root conversation’s Session panel to see members under **Subagents**. If [Team mode](../../team/agent-team/README.md#use-this-package) is enabled, **Shared tasks** lists the board’s tasks below the members. The section stays hidden when the current Session’s `agentTeam` projection is disabled or has neither tasks nor a task-record error. Subagent navigation works independently of Team mode.

The Web model menu has no Team switch, and `/team` is not registered. New root Sessions default to Team mode off. Resuming a Session preserves its saved mode.

Chat hides historical `/team on` and `/team off` receipts with pending or successful outcomes. Failures remain visible with an Agents icon, a localized “Agent teamwork” title, and a localized failure prefix followed by the first nonempty line of the recorded reason without translation. Expanding the receipt shows the full original error. Unknown or missing arguments retain a visible receipt.

The [Web bundle](../../bundle/web-app/README.md) loads this package by default. The Web Client loader mounts the `/client` export; the root Host export is inert, and the package has no user configuration fields.

### Inspect the task board

In-progress tasks appear first, then pending tasks, each in source order. Completed tasks appear in reverse source order because the board stores no completion time. When the panel auto-collapses this section, it shows up to five active tasks. Use **Expand** or **Collapse** to change the view. The panel remembers the choice for this Session across hide and show.

Pending tasks (both ready and blocked) use `waiting`, in-progress tasks use `running`, completed tasks use `done`, and a projection failure uses `attention`; each row sets `time: null` because shared tasks carry no state-change timestamp, so the panel shows no elapsed or relative duration.

The panel draws the section title and grey total count badge from this package's `sessionPanelActivities` registration, ordering active tasks ahead of completed tasks in one flat list (expanding all rows while total items across all activity sections are 10 or fewer, and otherwise selectively auto-collapsing lowest-weight sections down to 10 visible items). Compact read-only rows show the subject, status icon, and expand chevron on one 28px line, with 13px primary titles; expanded details (rendered through `conversation.session.panel.activity.item.content`, key `shared-tasks`) use 12px text and start at the title's edge. Resting the pointer on a collapsed row for 500ms opens a hover card with the full subject, status, description, and owner. Task rows follow the panel's columns: the status glyph's center 14px from the row start, titles at 30px, and the chevron's center 14px from the row end. All task details start closed; opening one closes the previous task. Details show only the full description when present, followed by a single-line owner label and owner name in the same color with a 4px gap. Long owner names are ellipsized and reveal their full text in a tooltip only when clipped. Owner tooltips appear after 500ms of hover. Owners display the task's saved `ownerName`, such as `lead` or `reviewer/checker`, independently of loaded subagent catalogs. A task without `ownerName` displays its `ownerId`; a task without either field displays the localized unowned label. The Session panel scrolls the board; task lists and details have no nested scrolling. Agents mutate tasks through tools; the panel provides no mutation controls. A projection failure is reported as an `attention` activity item so it remains immediately visible at the top of the section even when no tasks exist.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Client registers its locale dictionaries and a `sessionPanelActivities` activity (`id: 'shared-tasks'`, `order: 250`, `showOnIsland: false`). It registers `conversation.session.panel.activity.item.content` under `shared-tasks` and `conversation.chat.commandview` under `team` for historical receipts. It mounts no Remote namespace. Disposing the plugin fiber removes these registrations.

The Session panel owns showing, grouping, folding, scrolling, and dismissing the `shared-tasks` activity section. The activity reads the current Session's `agentTeam` projection from `ctx.sessions`, projecting nondeleted tasks and any projection failure into `SessionPanelActivityItem` rows while enabled; `TeamTaskContent` reads the same projection through `useProjection('agentTeam')`. Task IDs, dependencies, readiness, write scopes, and write scope warnings remain in task data but are not displayed as detail fields.

The [Chat visibility policy](../ui-chat/src/client/contract/chat-visibility.ts) hides only historical commands named `team` whose trimmed recorded arguments are exactly `on` or `off` and whose outcome is pending or successful. The remaining receipts use a localized running summary or preserve raw successful output, with a localized completed fallback when that text is empty. Rendering neither reads the current Team projection nor parses English outcome text. Filtering and localization affect only Chat presentation: command records, logs, trajectory, and raw errors remain unchanged.

| File | Role |
|---|---|
| [`src/client/mount.ts`](src/client/mount.ts) | Locale, shared tasks, and historical command receipts |
| [`src/client/TeamBoard.tsx`](src/client/TeamBoard.tsx) | Projection-derived task section |
| [`src/client/locales.ts`](src/client/locales.ts) | Panel and command copy in eight languages |
| [`src/index.ts`](src/index.ts) | Inert Host entry |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Web bundle](../../bundle/web-app/README.md) — mounts the Client plugin by default.
- [Agent Teams service](../../team/agent-team/README.md) — authoritative task and projection behavior.
- [Session panel](../ui-session-panel/README.md) — hosts the Shared tasks section and draws its title.

-----

<a id="model-experience"></a>
## Model Experience

None, as this browser projection registers no model-facing input.

#### KV Cache effect

No direct effect; the Team tools and ordinary conversation submission own any later model-visible use.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No mailbox timeline** — the panel displays tasks, not messages.
- **No lifecycle or workspace controls** — the panel cannot spawn, rename, delete, or interrupt teammates, and write scopes remain advisory metadata.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
