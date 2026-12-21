---
description: "面向选择、组合或排查自动 Goal Round 的用户与维护者的同会话续行驱动器说明。"
kind: "package-reference"
---

# @deepseek-ai/dsh-goal-round-driver

[English](README.md) | 中文

## 概述

`dsh-goal-round-driver` 会在同一会话内自动继续 active goal，但前提是 agent（智能体）已空闲、续行已启用且配置的 Round 额度仍有剩余。每个 Round 都让模型获得另一次推进目标的机会；只有进入模型历史的 goal Round 才消耗额度，额度耗尽时会记录 blocker。Goal Round 的调度不需要配置：goal 定义 Round 上限，`dsh-tool-goal` 定义重复受阻后何时停止续行。除 goal 之外，本插件还负责默认开启的轮末自检：当一轮结束时仍有工作、且没有 goal 接管该会话，它会排入配置好的自检问题，并把会话继续推进到模型通过 `turn_status` 声明 `done` 或 `blocked`，或该请求的自检额度耗尽为止。若任务需要无人值守的多轮推进，应与 `dsh-goal` 和 `dsh-tool-goal` 一起挂载；若每一步都需要人工 steering（中途引导），则不要挂载。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当 active 的 goal 应在无人干预的情况下持续推进时，挂载 `dsh-goal-round-driver`。它与 goal 服务和 goal 工具组合使用：服务拥有状态，工具让模型控制状态，本包负责调度轮次。

### 组合方式

把驱动器挂载在 goal 服务与 goal 工具旁边。Goal Round 本身不需要配置；轮末自检接受三个可选键：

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

`turnGuardEnabled` 默认为 `true`，`turnGuardMaxRounds` 默认为 `8`，`turnGuardQuestion` 默认为内置的中文问题；如果模型应看到某一种固定措辞，请按部署语言设置问题。自检启用时才会注册 `turn_status` 工具及其提示词策略。

`maxGoalRounds` 属于 goal 定义，面向模型的阻塞阈值属于 `dsh-tool-goal`；在驱动器中重复任一数值都可能产生分歧策略。

### 每轮做什么

当对应的活跃 agent 处于 idle，且存在 active、已启用续行、仍有容量的 goal 时，驱动器会排入一条 goal-round 提示词。它点明以 JSON 引用的目标、Round 编号与上限，并告诉模型以当前工作区、工具结果和持久状态为准。被接纳的 Round 会开启独立请求序列，因此 Chat 会在 goal 消息之前渲染其自包含请求 header。该 Round 以 goal 来源的用户消息进入历史；只有进入步骤的 goal 消息消耗上限，人类消息和陈旧预留不会消耗。goal 生命周期变更仍必须通过 `dsh-tool-goal` 的独立权限检查。

### 何时停止续行

Round 只在整个 agent 进入 idle 时启动；加载了子 agent 服务时，还要等该 agent 仍在推进的后代全部结束后才启动；完成、暂停和阻塞会阻止续行；宿主发起的暂停还会中止正在运行的轮次，而模型在自己轮次内发起的暂停会正常结束。编辑只会通过修订栅栏使进行中的 Round 失效，驱动器会继续新修订。轮次因模型输出上限（max tokens）结束不属于人工停止：续行保持启用，下一轮照常开始；只有连续三次截断才会以稳定代码 `max-tokens` 阻塞该 goal。驱动器也会在以下情况自行停止：持久性写入失败、agent 被取消、插件卸载，或 Round 上限耗尽——上限耗尽时它会以稳定代码 `round-limit` 记录一个 blocker。取消绝不会自动重启 Round：Round 已在进行的 goal 会在下一次 idle 时被暂停；与 goal 尝试无关的取消只会停用续行。Agent 被处置（例如进程正常关停，或重载拥有该 Agent 的插件）时，Round 以 `disposed` 原因中止，此时只停用续行，goal 保持 active，与插件卸载时一致；用户、父 Agent 与 hook 发起的取消仍会暂停它。agent 进入 idle 时仍在排队的 Round 提示会从收件箱移除，后续人类输入不会排在它后面等待；被取消的轮次属于其他工作时，续行会被停用而不是暂停。

声明夜间模式的 goal 还会在 `deadlineAt`、轮次预算（`maxGoalRounds`）或可选 token 预算到达时停止。截止时间之前，驱动器会预留 `wrapUpReserveMs` 作为收尾时间：在该窗口内开始的 Round 会携带收尾指令，要求模型用 `update_goal action handoff` 提交晨间交接；没有提交时，宿主会写入回退交接。停止夜间运行会记录固定格式的晨间交接并暂停 goal。夜间运行打开期间，审批请求会被拒绝，用户问题会收到跳过答复；两者都会记录为持久的 `goal/night` 跳过记录。截止时间与预算由定时器强制执行，即使轮次正在运行也不例外，因此夜间停止提交时会取消运行中的轮次。

轮末自检会在以下情况停止：模型声明 `done` 或 `blocked`、人类消息开启新请求、会话属于被委派的子 agent、agent 上存在 goal，或该请求的 `turnGuardMaxRounds` 已耗尽；用户取消会抑制下一次自检。自检轮在模型声明 `done` 处立即结束（这条工具结果直接收尾该轮），因此需要用户看到的说明必须与 `turn_status` 写在同一条消息里；`continue` 与 `blocked` 仍会占用模型的下一次输出（阻断必须给出原因）。被宿主处置结束的轮次也不排入自检问题——关闭进程，或重载拥有该 Agent 的插件，都属于这种情况：下一个宿主会通过自己的重启恢复继续这个请求，此处排入的问题会作为同一次中断的第二个续行消息送达。自检的轮次不会消耗 goal 的额度。

确定性失败会在每次尝试时原样重复：工作目录不存在、非法或不可达（`WORKING_DIRECTORY_INVALID`、`WORKING_DIRECTORY_NOT_FOUND`、`WORKING_DIRECTORY_UNAVAILABLE`）、凭据不可用（`AUTH`、`ACCOUNT_SIGN_IN_REQUIRED`、`ACCOUNT_TOKEN_INVALID`、`INVALID_CREDENTIAL`、`MISSING_CREDENTIAL`、`NO_CREDENTIAL_STORE`），以及被提供方判定为请求本身非法的 `INVALID_REQUEST`、`UNSUPPORTED_OPTION`、`UNSUPPORTED_SCHEMA`。对这些错误，驱动器只放行 1 轮自动自检（提示词标为 `第 1/1 轮`）而不是整个额度，既保留模型唯一一次可行动的机会，也不再让会话反复上报同一个错误。新的用户消息会恢复完整额度。

`UNSUPPORTED_REASONING_EFFORT` 和 `UNKNOWN_MODEL` 会抑制当前人类请求的后续自检，同时保留原始轮次错误、任务状态及所选模型和思考档位。修正选择或恢复目录后，发送新的人类消息即可恢复自检。仅更改选择不会唤醒 agent，自动消息也不会解除此抑制。

### resume、fork 或卸载之后

把驱动器挂载到现有 agent 上绝不会启用任何 goal 的续行；会话 resume 或 fork 后，active 的 goal 会保持停用续行，直到用户明确授权 resume——驱动器绝不会自行复活工作。卸载插件会取消进行中的 Round，并确保不再启动后续 Round。会话开始边界、重启或驱动器重载会改为核对打开的夜间 goal：已记录交接但尚未提交暂停的 goal 会被暂停，已过期或超出预算的运行会写入交接并暂停，仍然有效的运行会通过 `resume()` 重新启用——这会推进 revision 并拒绝重启前的任务回写。夜间交接完成后再由人类 resume 会结束夜间模式；新的声明会分配新的运行 id。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释驱动器如何在无竞态的情况下调度 Round；可观察行为已在[使用本包](#use-this-package)中说明。

### 设计

- **先预留，后准入。** idle 时驱动器为当前 `{ goalId, revision }` 预留 `roundsStarted + 1`，排入一条携带 goal 消息来源的 `<goal_round>` 提示词；只有进入步骤的 `user/message` 才会增加 `roundsStarted`。因陈旧而被拒绝的预留不会消耗 Round 编号。
- **竞态防护。** `agent/pre-step` 监听器会在下游监听器前后验证完整的已领取记录与当前 goal，因此陈旧、已取消或竞争中的提示词会在其步骤进入前被拒绝。在预留前到达的人类工作会让自动工作让行，直到 agent 重新进入 idle。
- **持久性检查点。** `goal/changed` 会产生持久性义务：排队工作前，驱动器会等待 `ctx.sessions.flush()`，并在等待后重新检查 goal revision 与竞争输入。通过 `agent/error` 到达的 flush 失败会停用续行，避免另一 Round 启动。
- **fail-closed teardown。** Teardown 会关闭准入、停用所有活跃 goal 的续行、以 `parent` 原因取消进行中的工作，并在事件防护仍生效的情况下等待驱动器和 agent 完全停稳。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：驱动器状态机、竞态防护、teardown |
| [`src/prompt.ts`](src/prompt.ts) | 保留的 `<goal_round>` 续行提示词 |

### Round 提示词

保留的提示词是一个文本块：前几行为 JSON 引用的目标与 `round/maxGoalRounds`，其后是工作指令。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

驱动器消费 goal 状态并把策略交由 goal 工具处理；需要了解周边约定与设计理由时阅读以下页面。

- [goal 服务](../goal/README.zh.md)——本驱动器继续推进的 goal 状态与生命周期。
- [goal 工具](../tool-goal/README.zh.md)——面向模型的工具及其执行时权限检查。

-----

<a id="model-experience"></a>
## 模型体验

### Goal Round 提示词

#### 模型看到的内容

每个已准入 Round 都是一段保留的用户角色 `<goal_round>` 块，其中点明完整目标与正数 Round 编号。更早的用户消息、goal 状态快照、assistant 输出与工具记录仍保留在同一会话历史中。打开的夜间运行的 Round 还会点明截止时间与 token 状态；收尾窗口内的 Round 会追加收尾与交接指令。

#### Token 影响

每个已准入 Round 会增加一个固定指令块和目标。后续请求会重新发送保留的 Round，直到压缩（compaction）将其遮蔽；不会创建新 agent，也不会复制对话前缀。

#### KV Cache 影响

在一个 epoch 内仅追加：每个已准入 Round 都会在可复用前缀后扩展现有对话。压缩可能替换派生历史后缀，并移动可复用边界。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明驱动器何时不合适或需要特别注意。它们是当前包约束，不是任务积压。

- **没有独立评估器**——面向模型的 goal 策略会判断证据是否足以完成，以及 blocker 在语义上是否未变；评估器支持的认证仍保持暂缓。
- **只在同一会话执行**——此包有意不 spawn 新 agent、不 fork 会话前缀，也不实现 Ralph 风格的独立尝试；该工作流属于单独的插件层。
- **已接受队列的卸载竞态**——Cordis 插件卸载是异步的。已经被 agent inbox 接受的 goal 提示词可以在卸载开始前启动并消耗其 Round；teardown 随后会取消请求、停用 goal 的续行并等待完全停稳。不会再启动后续 Round。
- **夜间模式预算，不是通用资源策略**——普通 goal 只限制轮次；声明的夜间运行额外加入挂钟截止时间、收尾预留与可选 token 预算，到达后驱动器停止并写出晨间交接。货币、提供方配额与风险阈值仍不在 goal 领域内。
- **异常情况不自动重试**——暂时性的提供方与持久化失败需要之后由用户授权 resume，而不会采用隐式重试策略。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文，明确不具权威性。开放且未决的方向：异常失败重试策略与逐轮评估器认证；两者按设计都留在本包之外。

</details>
