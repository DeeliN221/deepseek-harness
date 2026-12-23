---
description: "在 Web 中向已有会话发送消息，或在登记过的工作区新建会话并委派任务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-session-control

[English](README.md) | 中文

## 概述

Web agent（智能体）可以向已有会话发消息，也可以启动独立的项目会话。两个工具都在消息入队后返回回执，调用方可继续工作。项目派发还会保存持久任务账本，把每个结束的轮次回报给调用方，支持结构化的任务报告与问题，在 Host 重启后恢复未完成任务，并发现已丢失的任务。Web 组合包默认禁用本插件。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

通过 profile patch 启用 `@deepseek-ai/dsh-web-app` bundle 中处于禁用状态的 `tool-session-control` 行；[用户指南](../../../docs/user/session-control.zh.md)给出该 patch 以及检查合成后该行的方法。

### 何时选择

启用 `sendMessage` 后，agent（包括 subagent）可跨工作区联系任何普通会话。启用 `dispatchProject` 后，根会话可为用户明确委派的工作新建带标题的会话。同一棵 subagent 树的成员可通过 [subagent 控制](../../subagent/tool-subagent-control/README.zh.md)提供的 `send_message` 互相联系。

### 最小配置

```yaml
- id: tool-session-control
  disabled: false
```

启用该行后，默认设置为 `sendMessage: true` 和 `dispatchProject: false`。插件需要 `ctx.tools`、[API Session Controller](../../api/session-controller/README.zh.md) 提供的 `ctx.sessionController` 和 [Workspace](../../workspace/workspace/README.zh.md) 提供的 `ctx.workspaceRegistry`。启用 `dispatchProject` 时，还需要[存储域](../../storage/storage-domain/README.zh.md)的 `ctx.storageDomain` 与 `ctx.agents`；Host 在 `$DSH_HOME/storages` 下的 `project_tasks` 域保存账本。`watchdogIntervalMs` 设置丢失任务的检查间隔，默认 30000，设为 0 关闭定时器。仅允许项目派发时，使用下面的补丁。

```yaml
- id: tool-session-control
  disabled: false
  config:
    sendMessage: false
    dispatchProject: true
```

### 委派项目

调用 `dispatch_project({ cwd: "/project", title: "Review", prompt: "Review the change and report risks." })` 时，`cwd` 必须是已登记工作区的绝对路径。工具只在根会话本轮收到用户消息时接受调用。模型负责判断用户是否明确授权了这次委派。项目回报本身无法触发再次派发。

项目会话沿用调用方的原生模型选择、agent 预设、沙盒模式和审批策略。`workspace-write` 仅允许派发到当前沙盒工作区根目录。计划模式生效或等待启用时禁止派发。缺少权限预设、沙盒、审批或计划模式服务时，工具拒绝派发。

成功回执含 `status: "accepted"`、`parentSessionId`、`sessionId`、`cwd`、`title` 和 `messageId`。取消或失败可能留下已创建的会话；收件箱接收失败会删除该任务记录。收到 `PROJECT_DISPATCH_UNCONFIRMED` 时，先检查错误中指明的会话，避免重复派发。

接收之后，任务会话每个结束的轮次都会向调用方回报一条消息，不只是首轮。Host 停止时因释放而被中止的任务轮次会保持运行记录，供下次启动恢复。启动时逐条解析运行中的记录：仍在运行的 Agent 保持运行，空闲任务标为可继续，会话不存在或无法恢复的标为已中断；调用方对可继续和已中断的任务各收到一次提示，被中断的半轮不会重放。看门狗发现运行中的记录对应的在线 Agent 已消失时，将其标为已丢失并提示调用方一次。`projectTasks` Remote 命名空间用 `watch` 流式返回完整账本，并接受按任务会话调用的 `dismissAttention`；会话面板读取该视图，并复用现有会话提问 Remote 给运行中的任务发补指令。

被派发的任务会话可以调用 `project_task_report`，提交 `progress`、`waiting`、`ready`、`blocked`、`failed` 或 `dropped` 状态、摘要和可选问题。常规 `progress` 报告留在任务内部；新问题或非进展结果会转交给调用方，`ready`、`blocked`、`failed` 会提高任务待处理程度。问题会跨后续报告保持，直到被非空新问题、空字符串或 `ready` 报告清除。报了 `progress` 后没有最终报告就结束轮次的任务会变为 `waiting`。

### 向已有会话投递消息

调用 `session_send_message({ session_id: "target-id", message: "Please review the result." })` 可获得 `{ "message_id": "accepted-message-id" }`。回执确认目标收件箱已将该消息作为 steer 输入接收，不表示接收方已经运行或回复。工具通过 `ctx.sessionController.resolveAgent()` 解析目标：复用在线 Agent，并发调用方共享同一次冷恢复，Session 控制器会像对待在 GUI 中打开的会话一样让恢复出的 Agent 保持驻留。

| 条件 | 结果 |
|---|---|
| 没有调用智能体 | `ToolContextUnavailableError`（`TOOL_CONTEXT_UNAVAILABLE`） |
| 消息只有空白字符 | `ToolArgsError`（`INVALID_ARGS`），在激活之前 |
| 目标是调用方自己的会话 | `SESSION_MESSAGE_SELF` |
| 目标在激活前或激活后已归档 | `SESSION_MESSAGE_ARCHIVED`；目标保持归档 |
| 目标归 subagent 路由所有 | `SESSION_MESSAGE_SUBAGENT_OWNED`；目标对本工具不可用 |
| 其他 Session 控制器失败，包括未知会话或没有工作目录的会话 | 控制器的 `RemoteError` 错误码，例如 `session/not-found` 或 `session/writer-held` |

`SESSION_MESSAGE_*` 失败均为 `SessionMessageError` 实例，在目标收件箱接收消息之前抛出。接收前的取消会使调用失败并立即停止等待；已在进行的恢复会在 Session 控制器下继续，工具在取消后不会投递任何内容。接收后的取消可能返回 `ABORTED`，即使消息已经送达。取消不会撤回已接收的输入，也不能证明消息未送达。工具从不自动重试。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

工具从运行时的调用智能体获取发送者，因此模型无法选择发送者身份。它先检查 Workspace 注册表的归档列表，在与调用方取消信号竞争的同时等待 Session 控制器完成激活，随后再次检查取消状态和归档列表。它使用 `@deepseek-ai/dsh-subagent` 声明的 `agent-message` 来源构造消息，记录调用方的 `senderSessionId`，在正文前加上 `Session <caller session id> sent a message: ` 前缀，然后对目标调用 `steer()`。该前缀不同于 `send_message` 的 `Agent <name> sent a message: `：后者的名称只能在同一棵 subagent 树内解析。收件箱失败原样传播。[工具流水线](../../core/tools/README.zh.md)沿用普通取消行为。Host 展示器显示目标 id 和消息正文；[Web 工具卡片](../../client/ui-tool/README.zh.md)从已记录的结果中推导接收状态和消息 ID。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 配置与已有会话的消息投递 |
| [`src/dispatch-project.ts`](src/dispatch-project.ts) | 项目核验、会话创建和权限继承 |
| [`src/report-project-task.ts`](src/report-project-task.ts) | 面向任务会话的结构化进展、结果、阻塞与问题报告 |
| [`src/task-ledger.ts`](src/task-ledger.ts) | 任务记录、轮次回报、结构化报告与问题、启动恢复、丢失任务看门狗与 `projectTasks` Remote 命名空间 |
| [`src/domain.ts`](src/domain.ts) | 持久 `project_tasks` 存储域 |
| [`src/types.ts`](src/types.ts) | 浏览器可用的账本视图与请求类型 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [向另一个 Session 发送消息](../../../docs/user/session-control.zh.md) — 在 Web profile 中启用本工具。
- [API Session Controller](../../api/session-controller/README.zh.md) — 会话激活、恢复与所有权。
- [subagent 控制](../../subagent/tool-subagent-control/README.zh.md) — subagent 树内的 `send_message`。
- [工具](../../core/tools/README.zh.md) — 调用、取消和结果记录。

-----

<a id="model-experience"></a>
## 模型体验

### 工具 Schema 与结果

#### 模型看到什么

[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-session-control)列出了工具 schema。它们都不接受发送者身份或权限覆盖参数，消息工具要求用户明确提出请求。`session_send_message` 返回 `{"message_id":"..."}`，`dispatch_project` 还会标明项目及其会话，`project_task_report` 返回 `{"reported":true,"state":"..."}` 且只接受被派发任务会话调用。回执只确认消息已入队或报告已记录。此后每个任务轮次结束、结构化待处理或结果报告、启动恢复提示和丢失任务提示都会作为新的调用方消息到达。

#### Token 影响

工具可见时，其 Schema 会占用提示词 Token。每次调用会向调用方历史追加参数和精简回执。

#### KV Cache 影响

启用或禁用该行会改变工具 Schema 列表，并可能从第一个发生变化的 Schema token 起使缓存复用失效。调用和回执追加到常规历史中，不会改写之前的消息。

### 投递的消息

#### 模型看到什么

已有会话收到 `Session <caller session id> sent a message: ` 前缀和消息正文。新项目会话收到来自父会话的 `agent-message` 任务。父会话在后续轮次收到首轮状态。若有可用的回复摘录，工具会将其标注为不可信数据。

#### Token 影响

接收方记录前缀和任务正文。项目回报会把状态和可用的回复摘录追加到父会话历史。

#### KV Cache 影响

在接收方只追加；消息在其下一个输入边界加入，不会改写之前的消息。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **恢复提示需要调用方可达** — 调用方会话已归档或无法解析时，任务仍记录新状态，但调用方收不到提示，也不会安排重试。
- **被中断的轮次不会重放** — 启动恢复只把任务标为可继续，并让未完成的半轮保持关闭；是否继续由调用方或会话面板决定。

- **回报不是持久投递** — 结构化报告和问题先记录到账本，但调用方会话已归档或不可达时，转交不会重试。完整记录可在项目会话中查看。
- **仅限 Web 组合** — 只有 dsh-web-app bundle 声明该行；`headless`、`sdk`、`sdk-minimal` 和 `acp` profile 不挂载 Session 控制器，也不提供 `session_send_message`。
- **subagent 目标不可用** — subagent 可以向普通 Session 发消息，但该 Session 无法通过本工具回复它。独立的 `send_message` 工具只能访问调用方自身 subagent 树内的成员。
- **自动回复循环** — 自动回复可能反复唤醒两个 Session 并消耗 token。仅在用户明确要求时使用的指令依赖模型遵循；运行时不限制消息发送速率或转发跳数。
- **仅文本，不等待回复** — 消息只包含文本；工具不附加文件，也不等待接收方的轮次或回答。
- **恢复出的 Agent 保持驻留** — 为投递消息而冷恢复的目标会在 Session 控制器下保持加载，与在 GUI 中打开的会话相同。
- **结果未知时不可安全重试** — 接收不具备幂等性；调用方必须保留已知成功的回执，且不得自动重复发送。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
