---
description: "The same-session continuation driver for users and maintainers choosing, composing, or debugging automatic goal rounds."
kind: "package-reference"
---

# @deepseek-ai/dsh-goal-round-driver

English | [中文](README.zh.md)

## Summary

`dsh-goal-round-driver` automatically continues an active goal in the same session while the agent is idle, continuation is armed, and the configured round allowance remains. Each round gives the model another turn toward the objective; only goal rounds that reach model history consume the allowance, and exhaustion records a blocker. Goal-round scheduling is configuration-free: the goal defines the round limit, and `dsh-tool-goal` defines when repeated blocking stops continuation. Beyond goals, the plugin also owns a default-on turn-end self-check: when a turn ends while work remains and no goal owns the session, it queues the configured question and keeps the session moving until the model declares `done` or `blocked` through `turn_status`, or the per-request self-check allowance is exhausted. Mount it with `dsh-goal` and `dsh-tool-goal` for unattended multi-round progress; omit it when each step requires human steering.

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

Mount `dsh-goal-round-driver` when an active goal should keep making progress without human intervention. It composes with the goal service and the goal tools: the service owns the state, the tools give the model control over it, and this package schedules the rounds.

### Compose it

Mount the driver beside the goal service and the goal tools. Goal rounds take no configuration; the turn-end self-check accepts three optional keys:

```yaml
- id: goal
  name: '@deepseek-ai/dsh-goal'

- id: tool-goal
  name: '@deepseek-ai/dsh-tool-goal'

- id: goal-round-driver
  name: '@deepseek-ai/dsh-goal-round-driver'
  config:
    turnGuardEnabled: true
    turnGuardMaxRounds: 8
    turnGuardQuestion: '任务是否全部完成，停在这是否真是因为必须由用户做方向性决策或者高危操作批准？如果不是，请继续自动推进，不要等待用户简单发送继续指令催促。'
```

`turnGuardEnabled` defaults to `true`, `turnGuardMaxRounds` to `8`, and `turnGuardQuestion` to the bundled Chinese question; set a question in the deployment language when the model should see one specific wording. The self-check registers the `turn_status` tool and its prompt policy only while it is enabled.

`maxGoalRounds` belongs to the goal definition, while the model-facing blocked threshold belongs to `dsh-tool-goal`; duplicating either value in the driver could produce divergent policy.

### What each round does

With an exact live agent idle, an active armed goal, and remaining capacity, the driver queues one goal-round prompt. It names the JSON-quoted objective, round number, and cap, and tells the model to use current workspace, tool results, and durable state as authority. An accepted round starts a distinct request series, so Chat renders its self-contained request header before the goal message. The round enters history as a goal-sourced user message; only an entered goal message consumes the cap, while human messages and stale reservations do not. Goal lifecycle mutations still require the independent authority checks in `dsh-tool-goal`.

### When continuation stops

A round starts only at whole-agent idle and, when the subagent service is loaded, only after the agent's progressing descendants settle; completion, pause, and blocking suppress continuation; a host-initiated pause also aborts the turn already running, while a model-initiated pause inside its own turn finishes normally. An edit only invalidates an in-flight round through the revision fence, and the driver continues the new revision. A turn ended by the model output limit is not a human stop: continuation stays armed and the next round starts, and only three consecutive truncations block the goal with the stable code `max-tokens`. The driver also stops on its own when a durability write fails, the agent is cancelled, the plugin unloads, or the round cap is exhausted — at the cap it records a blocker with the stable code `round-limit`. Cancellation never auto-restarts a round: a goal whose round was under way is paused at the next idle point, and a cancellation unrelated to a goal attempt only disarms continuation. Agent disposal, such as a graceful process shutdown or a reload of the plugin that owns the Agent, aborts the round with the `disposed` cause and only disarms continuation, so the goal stays active, as on plugin unload; user, parent, and hook cancellations still pause it. A round prompt still queued when the agent reaches idle is removed from the inbox, so later human input does not wait behind it; when the cancelled turn belonged to other work, continuation is disarmed rather than paused.

A goal with night mode also stops at its declared `deadlineAt`, at its round budget (`maxGoalRounds`), or at its optional token budget. Before the deadline, the driver reserves `wrapUpReserveMs` for wrap-up: a round started inside that window carries the wrap-up instruction that asks the model to submit the morning handoff with `update_goal action handoff`; without one, the host writes a fallback handoff. Stopping a night run records the fixed morning handoff and pauses the goal. While a night run is open, approval requests are rejected and user questions receive skipped answers; both are recorded as durable `goal/night` skip records. Deadlines and budgets are enforced by timers even while a turn is running, so a running turn is cancelled when the night stop commits.

### After resume, fork, or unload

The turn-end self-check stops when the model declares `done` or `blocked`, when a human message starts a new request, when a delegated subagent owns the session, when a goal exists on the agent, or when `turnGuardMaxRounds` is exhausted for that request; a user cancellation suppresses the next question. A self-check turn ends at its own `done` declaration — that tool result concludes the turn — so an explanation the user must see has to ride the same message as `turn_status`, while `continue` and `blocked` still spend the model's next step (a block needs its reason). A turn the Host disposed — a shutdown, or a reload of the plugin that owns the Agent — queues no question either: the next Host continues that request through its own restart recovery, and a question queued here would reach it as a second continuation of the same interruption. Its rounds never consume a goal's allowance.

A deterministic failure — a missing, malformed, or unreachable working directory (`WORKING_DIRECTORY_INVALID`, `WORKING_DIRECTORY_NOT_FOUND`, `WORKING_DIRECTORY_UNAVAILABLE`), unusable credentials (`AUTH`, `ACCOUNT_SIGN_IN_REQUIRED`, `ACCOUNT_TOKEN_INVALID`, `INVALID_CREDENTIAL`, `MISSING_CREDENTIAL`, `NO_CREDENTIAL_STORE`), or a request the provider rejects as malformed (`INVALID_REQUEST`, `UNSUPPORTED_OPTION`, `UNSUPPORTED_SCHEMA`) — repeats identically on every attempt. For those the driver admits one automatic round instead of the configured allowance and names it `第 1/1 轮`, so the model still gets the one chance it can act on while the session stops reporting the same error. A new human message restores the full allowance.

`UNSUPPORTED_REASONING_EFFORT` and `UNKNOWN_MODEL` suppress further self-checks for the current human request while preserving the original turn error, task status, and selected model and effort. After correcting the selection or restoring the catalog, send a new human message to restore self-checks. Selection changes alone do not wake the agent, and automatic messages do not clear this suppression.

Mounting the driver over an existing agent never arms a goal, and after session resume or fork an active goal stays disarmed until an explicit human-authorized resume — the driver never revives work on its own. Unloading the plugin cancels any in-flight round and ensures no later round starts. A session-start edge, restart, or driver reload reconciles an open night goal instead: a recorded handoff that never reached its pause is paused, an expired or over-budget run writes its handoff and pauses, and a still-valid run is rearmed through `resume()`, which advances the revision and fences tasks from before the restart. A completed night handoff followed by a human resume leaves night mode ended; a new declaration allocates a fresh run id.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains how the driver schedules rounds without races; the observable behavior is covered in [Use this package](#use-this-package).

### Design

- **Reservation, then admission.** At idle the driver reserves `roundsStarted + 1` for the current `{ goalId, revision }`, queues one `<goal_round>` prompt with a goal message source, and only an entered `user/message` increments `roundsStarted`. A reservation rejected as stale does not consume the round number.
- **Race fences.** The `agent/pre-step` listener verifies the complete claimed record against the current goal both before and after downstream listeners, so a stale, cancelled, or competing prompt is rejected before its step enters. Human work that arrives before a reservation makes automatic work yield until the agent is idle again.
- **Durability checkpoint.** `goal/changed` creates a durability obligation: before queuing work the driver awaits `ctx.sessions.flush()` and rechecks the goal revision and competing input after the await. A flush failure arriving through `agent/error` disarms continuation before another round can start.
- **Fail-closed teardown.** Teardown closes admission, disarms every live goal, cancels active work with the `parent` cause, and awaits the driver plus agent quiescence while its event fence remains installed.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: driver state machine, race fences, teardown |
| [`src/prompt.ts`](src/prompt.ts) | The retained `<goal_round>` continuation prompt |

### The round prompt

The retained prompt is one text block: the JSON-quoted objective and `round/maxGoalRounds` on the first lines, then the working instructions.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

The driver consumes the goal state and defers policy to the goal tools; read these pages for the surrounding contract and the design rationale.

- [Goal service](../goal/README.md) — the goal state and lifecycle this driver continues.
- [Goal tools](../tool-goal/README.md) — the model-facing tools and their execution-time authority checks.

-----

<a id="model-experience"></a>
## Model Experience

### Goal-round prompt

#### What the model sees

Each admitted round is one retained user-role `<goal_round>` block naming the full objective and positive round number. Earlier human messages, goal-state snapshots, assistant output, and tool records remain in the same session history. A round of an open night run also names the deadline and token status; a round inside the wrap-up window adds the wrap-up and handoff instruction.

#### Token effect

One fixed instruction block plus the objective is added per admitted round. Later requests resend retained rounds until compaction shadows them; no fresh agent or copied conversation prefix is created.

#### KV Cache effect

Append-only within an epoch: each admitted round extends the existing conversation after its reusable prefix. Compaction may replace the derived-history suffix and move the reusable boundary.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the driver is a poor fit or needs special care. They are current package constraints, not a task backlog.

- **No independent evaluator** — the model-facing goal policy decides when evidence is sufficient for completion and whether a blocker is semantically unchanged; evaluator-backed certification remains deferred.
- **Same-session execution only** — this package deliberately does not spawn a fresh agent, fork a session prefix, or implement Ralph-style independent attempts; that workflow belongs to its own plugin layer.
- **Accepted-queue unload race** — Cordis plugin unload is asynchronous. A goal prompt already accepted by the agent inbox can begin and consume its round before unload starts; teardown then cancels the request, disarms the goal, and awaits quiescence. No later round starts.
- **Night-mode budgets, not a general resource policy** — ordinary goals limit rounds only; a declared night run adds its wall-clock deadline, wrap-up reserve, and optional token budget, after which the driver stops and writes the morning handoff. Currency, provider quota, and risk thresholds remain outside the goal domain.
- **No abnormal auto-retry** — transient provider and persistence failures require a later human-authorized resume rather than an implicit retry policy.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers; it is explicitly non-authoritative. Open, undecided directions: an abnormal-failure retry policy and evaluator-backed round certification; both stay outside this package by design.

</details>
