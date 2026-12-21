---
description: "在 Web 会话面板的「共享任务」分栏中查看共享任务板。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-agent-team

[English](README.md) | 中文

## 概述

此包为会话面板添加「共享任务」分栏，位于「子智能体」与「后台任务」之间。Host 投影帧持续更新任务状态，无需刷新控件。普通 subagent（子智能体）导航负责成员列表和队友对话。Web bundle 默认加载此包；它不添加模型可见输入。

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

在根会话的会话面板中打开「子智能体」查看成员。开启 [Team 模式](../../team/agent-team/README.zh.md#use-this-package)后，可在成员下方的「共享任务」中查看任务板。当前会话的 `agentTeam` 投影未启用，或既无任务也无任务记录错误时，面板隐藏「共享任务」。无论 Team 模式是否开启，都可以使用「子智能体」导航。

Web 模型菜单不提供 Team 开关，系统也未注册 `/team` 命令。新根会话默认关闭 Team 模式。恢复会话时沿用已保存的选择。

Chat 隐藏历史 `/team on` 和 `/team off` 记录中尚未完成或执行成功的回执。失败回执仍显示 Agents 图标、本地化的“智能体团队协作”标题，以及本地化的失败前缀和已记录原因的首个非空行，不翻译原因原文。展开回执可查看完整原始错误。参数无法识别或缺失时仍显示回执。

[Web bundle](../../bundle/web-app/README.zh.md) 默认加载本包。Web Client loader 挂载 `/client` export；root Host export 不执行行为，本包也没有用户配置字段。

### 查看任务板

「共享任务」先列出进行中的任务，再列出待处理的任务，两组各自保持原顺序。任务板没有记录完成时间，已完成任务按原顺序倒序显示。面板自动折叠此分栏时，最多显示五个活跃任务。点击「展开」或「收起」可切换视图。在本次会话中隐藏再打开面板，仍会保留此选择。

待处理的 pending 任务（包括可开始和被依赖阻塞的）使用 `waiting`，进行中的任务使用 `running`，已完成的任务使用 `done`，投影失败使用 `attention`；由于共享任务没有状态变更时间戳，每条均设置 `time: null`，面板因此不显示耗时或相对时间。

面板根据本包注册的 `sessionPanelActivities` 活动绘制标题与灰色总计徽章，将活跃任务排在已完成任务之前组成单一平铺列表（所有活动分栏总项数不超过 10 时全部展开，否则按被折叠项总权重由低到高选择性折叠直至可见项不超过 10）。紧凑只读行在 28px 的一行中显示主题、状态图标和展开箭头，主标题 13px；展开详情（通过 `conversation.session.panel.activity.item.content` 的 `shared-tasks` 键渲染）使用 12px 文字，并从标题边缘开始。指针在收起的行上停留 500ms 后，悬停卡片显示完整主题、状态、描述和负责人。任务行遵循面板的列：状态图标中心距行起始 14px，标题从 30px 开始，箭头中心距行末端 14px。所有任务详情初始关闭，打开一项会关闭上一项。详情仅显示完整描述（如有），下方以单行显示负责人标签和负责人名称，两者使用相同颜色，间距为 4px。过长的负责人名称以省略号截断，仅在被截断时通过工具提示显示完整内容。负责人的工具提示在悬停 500ms 后显示。负责人显示任务保存的 `ownerName`，例如 `lead` 或 `reviewer/checker`，不依赖已加载的 subagent 目录。缺少 `ownerName` 时显示 `ownerId`；两个字段都没有时显示本地化的无负责人标签。会话面板负责任务板滚动，任务列表与详情不单独滚动。Agent 通过工具修改任务；面板不提供修改控件。投影失败作为一条 `attention` 活动项报告，即使没有任务也始终立即显示在分栏顶部。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

Client 注册语言字典和 `sessionPanelActivities` 活动（`id: 'shared-tasks'`、`order: 250`、`showOnIsland: false`）。它用 `shared-tasks` 键注册 `conversation.session.panel.activity.item.content`，用 `team` 键注册 `conversation.chat.commandview` 来显示历史回执。它不挂载 Remote 命名空间。销毁插件 fiber 时会移除这些注册。

会话面板负责 `shared-tasks` 活动分栏的显示、分组、折叠、滚动和关闭。该活动从 `ctx.sessions` 读取当前 Session 的 `agentTeam` 投影，并在启用时将未删除的任务和任何投影错误投影为 `SessionPanelActivityItem` 行；`TeamTaskContent` 通过 `useProjection('agentTeam')` 读取同一投影。任务 ID、依赖、准备状态、写入范围及其提示仍保留在任务数据中，但不作为详情字段显示。

[Chat 可见性策略](../ui-chat/src/client/contract/chat-visibility.ts) 仅隐藏名称为 `team`、已记录参数去除首尾空白后恰为 `on` 或 `off`，且尚未完成或执行成功的历史命令。其余回执在执行中显示本地化摘要，成功时保留原始结果文本，文本为空则使用本地化的完成提示。渲染既不读取当前 Team 投影，也不解析英文结果文案。过滤与本地化仅影响 Chat 展示：命令记录、日志、轨迹和原始错误均保持不变。

| 文件 | 职责 |
|---|---|
| [`src/client/mount.ts`](src/client/mount.ts) | 语言字典、共享任务和历史命令回执 |
| [`src/client/TeamBoard.tsx`](src/client/TeamBoard.tsx) | 从投影派生的任务区 |
| [`src/client/locales.ts`](src/client/locales.ts) | 八种语言的面板与命令文案 |
| [`src/index.ts`](src/index.ts) | 不执行行为的 Host entry |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Web bundle](../../bundle/web-app/README.zh.md)——默认挂载本 Client plugin。
- [Agent Teams 服务](../../team/agent-team/README.zh.md) — 任务和投影行为的权威来源。
- [会话面板](../ui-session-panel/README.zh.md)——承载「共享任务」分栏并绘制其标题。

-----

<a id="model-experience"></a>
## 模型体验

无直接影响，因为该浏览器 projection 不注册面向模型的输入。

#### KV Cache 影响

无直接影响；Team 工具与普通会话提交负责后续任何模型可见用途。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **无邮箱时间线** — 面板显示任务，不显示消息。
- **没有 lifecycle 或 workspace control**——panel 不能 spawn、rename、delete 或 interrupt teammate，write scope 仍只是提示性 metadata。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
