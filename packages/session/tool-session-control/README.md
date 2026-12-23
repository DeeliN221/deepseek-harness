---
description: "Message an existing Web Session or delegate a task to a new Session in a registered Workspace."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-session-control

English | [中文](README.zh.md)

## Summary

A Web Agent can send a message to an existing Session or start a separate project Session. Both tools return an inbox receipt so the caller can keep working. Project dispatch also keeps a durable task ledger, reports each finished turn to the caller, accepts structured worker reports and questions, recovers unfinished tasks after a Host restart, and notices lost tasks. The Web bundle disables the plugin by default.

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

Enable the disabled `tool-session-control` row of the `@deepseek-ai/dsh-web-app` bundle with a profile patch; the [user guide](../../../docs/user/session-control.md) shows the patch and how to inspect the composed row.

### When to choose it

Enable `sendMessage` to contact any ordinary Session across Workspaces, including from a subagent. Enable `dispatchProject` to start a titled Session for work the user explicitly delegates. Members of one subagent tree can use `send_message` from [subagent control](../../subagent/tool-subagent-control/README.md) to contact each other.

### Minimal configuration

```yaml
- id: tool-session-control
  disabled: false
```

An enabled row defaults to `sendMessage: true` and `dispatchProject: false`. It requires `ctx.tools`, `ctx.sessionController` from [API Session Controller](../../api/session-controller/README.md) and `ctx.workspaceRegistry` from [Workspace](../../workspace/workspace/README.md). With `dispatchProject`, it also requires `ctx.storageDomain` from [Storage Domain](../../storage/storage-domain/README.md) and `ctx.agents`; the Host stores the ledger in the `project_tasks` domain under `$DSH_HOME/storages`. `watchdogIntervalMs` sets the lost-task check interval; it defaults to 30000 and zero disables the timer. To allow only project dispatch, use this patch instead.

```yaml
- id: tool-session-control
  disabled: false
  config:
    sendMessage: false
    dispatchProject: true
```

### Delegate a project

Call `dispatch_project({ cwd: "/project", title: "Review", prompt: "Review the change and report risks." })` with the absolute path of a registered Workspace. The runtime requires a root Session with a user message in the current turn. The model checks that the user explicitly delegated this task. A project report alone cannot authorize another dispatch.

The project inherits the caller’s native model selection, Agent preset, sandbox mode and approval policy. `workspace-write` restricts dispatch to the current sandbox workspace root. Active or pending plan mode blocks dispatch. Dispatch also fails if permission presets, sandbox policy, approval or plan mode services are unavailable.

The receipt contains `status: "accepted"`, `parentSessionId`, `sessionId`, `cwd`, `title` and `messageId`. Cancellation or failure can leave a created Session; a failed inbox acceptance removes its task record. On `PROJECT_DISPATCH_UNCONFIRMED`, inspect the Session identified in the error before retrying.

After acceptance, the caller receives one relay message for every finished turn of the task Session, not only the first. A Host stop that disposes the task turn keeps the record running so the next start can recover it. On start, each running record is resolved: a running Agent stays running, an idle task is marked resumable, and a missing or unresumable Session is marked interrupted; the caller gets one notice for each resumable or interrupted task and no interrupted turn is replayed. The watchdog marks a running record lost and notifies the caller once when its live Agent is gone. The `projectTasks` Remote namespace streams the complete ledger with `watch` and accepts `dismissAttention` for the named task Sessions; the Session panel reads it and reuses the Session prompt Remote to steer running tasks.

A dispatched Session can call `project_task_report` with state `progress`, `waiting`, `ready`, `blocked`, `failed`, or `dropped`, a summary, and an optional question. Routine `progress` reports stay internal; a new question or a non-progress result is relayed to the calling Session, and `ready`, `blocked`, and `failed` raise the task's attention. A question stays open across later reports until a non-empty replacement, an empty question string, or a `ready` report clears it. A turn that ends after a `progress` report without a final report becomes `waiting`.

### Message an existing Session

Call `session_send_message({ session_id: "target-id", message: "Please review the result." })` to obtain `{ "message_id": "accepted-message-id" }`. The receipt confirms that the target inbox accepted the message as steering input; it does not mean that the recipient ran or replied. The tool resolves the target with `ctx.sessionController.resolveAgent()`: a live Agent is reused, concurrent callers share one cold restoration, and the Session controller keeps a restored Agent resident like a Session opened in the GUI.

| Condition | Result |
|---|---|
| No calling Agent | `ToolContextUnavailableError` (`TOOL_CONTEXT_UNAVAILABLE`) |
| Whitespace-only message | `ToolArgsError` (`INVALID_ARGS`), before activation |
| Target is the caller's own Session | `SESSION_MESSAGE_SELF` |
| Target is archived before or after activation | `SESSION_MESSAGE_ARCHIVED`; the target stays archived |
| Subagent routing owns the target | `SESSION_MESSAGE_SUBAGENT_OWNED`; the target is unavailable to this tool |
| Other Session controller failure, including an unknown Session or one without a working directory | The controller's `RemoteError` code, such as `session/not-found` or `session/writer-held` |

`SESSION_MESSAGE_*` failures are `SessionMessageError` instances raised before the target inbox accepted the message. Cancellation before acceptance fails the call and stops waiting immediately; a restoration already in progress continues under the Session controller, and the tool delivers nothing after cancellation. Cancellation after acceptance can return `ABORTED` even though the message was delivered. Cancellation does not retract accepted input or prove that nothing was delivered. The tool never retries automatically.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The tool takes the sender from the runtime's calling Agent, so the model cannot choose a sender identity. It checks the Workspace registry's archive list, waits for the Session controller's activation while racing the caller's signal, then rechecks cancellation and the archive list. It builds the message with the `agent-message` source that `@deepseek-ai/dsh-subagent` declares, records the caller's `senderSessionId`, prefixes the text with `Session <caller session id> sent a message: `, and calls `steer()` on the target. The prefix differs from the `Agent <name> sent a message: ` prefix of `send_message`, whose names resolve only inside one subagent tree. Inbox failures propagate unchanged. The [tool pipeline](../../core/tools/README.md) applies its ordinary cancellation behavior. The Host presenter shows the target id and message text; the [Web tool card](../../client/ui-tool/README.md) derives the accepted state and message ID from the recorded result.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Configuration and delivery to existing Sessions |
| [`src/dispatch-project.ts`](src/dispatch-project.ts) | Project checks, Session creation and permissions |
| [`src/report-project-task.ts`](src/report-project-task.ts) | Worker-facing structured progress, result, blocker and question reports |
| [`src/task-ledger.ts`](src/task-ledger.ts) | Task records, turn reports, structured reports and questions, startup recovery, the lost-task watchdog, and the `projectTasks` Remote namespace |
| [`src/domain.ts`](src/domain.ts) | The durable `project_tasks` storage domain |
| [`src/types.ts`](src/types.ts) | Browser-safe ledger view and request types |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Send a message to another Session](../../../docs/user/session-control.md) — enable the tool in a Web profile.
- [API Session Controller](../../api/session-controller/README.md) — Session activation, restoration, and ownership.
- [Subagent control](../../subagent/tool-subagent-control/README.md) — `send_message` within a subagent tree.
- [Tools](../../core/tools/README.md) — invocation, cancellation, and result recording.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema and result

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-session-control) lists the tool schemas. None accepts a sender ID or permission overrides; the message tools require an explicit user request. `session_send_message` returns `{"message_id":"..."}`. `dispatch_project` also identifies the project and its Session. `project_task_report` returns `{"reported":true,"state":"..."}` and is accepted only from a dispatched task Session. A receipt only confirms inbox acceptance or a recorded report. Each later task turn end, structured attention or result report, startup recovery notice, and lost-task notice arrives as a further caller message.

#### Token effect

The schema contributes prompt tokens whenever the tool is visible. Each call adds its arguments and a compact receipt to the caller's history.

#### KV Cache effect

Enabling or disabling the row changes the tool schema list and may invalidate reuse from the first changed schema token. Calls and receipts append to ordinary history without rewriting earlier messages.

### Delivered message

#### What the model sees

An existing recipient sees `Session <caller session id> sent a message: ` followed by the message text. A new project receives the task as an `agent-message` from its parent. The parent receives the first turn’s status and, when available, a text excerpt labeled as untrusted data in a later turn.

#### Token effect

The recipient records the prefix and task text. A project report adds its status and any excerpt to the parent’s history.

#### KV Cache effect

Append-only in the recipient; the message joins at its next input boundary without rewriting earlier messages.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Recovery notices need a reachable caller** — when the calling Session is archived or cannot be resolved, the task still records the new state, but the caller receives no notice and no retry is scheduled.
- **An interrupted turn is not replayed** — startup recovery marks a task resumable and leaves its partial turn closed; the caller or the Session panel decides whether to continue it.

- **Relays are not durable delivery** — structured reports and questions are recorded in the ledger first, but a relay to an archived or unreachable caller is not retried. Check the project Session for its full history.
- **Web compositions only** — only the dsh-web-app bundle declares the row; the `headless`, `sdk`, `sdk-minimal`, and `acp` profiles mount no Session controller and offer no `session_send_message`.
- **Subagent targets are unavailable** — a subagent can send to an ordinary Session, but that Session cannot reply to it with this tool. The separate `send_message` tool can address only members of the caller's own subagent tree.
- **Automatic reply loops** — automatic replies can repeatedly wake two Sessions and consume tokens. The explicit-user-request instruction relies on the model; the runtime applies no message-rate or hop limit.
- **Text only, no reply wait** — messages carry text only; the tool attaches no files and does not wait for the recipient's turn or answer.
- **Restored Agents stay resident** — a cold target restored for a message stays loaded under the Session controller, like a Session opened in the GUI.
- **No safe retry after an unknown outcome** — acceptance is not idempotent; callers must retain known successful receipts and must not repeat a send automatically.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
