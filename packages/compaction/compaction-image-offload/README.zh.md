---
description: "智能体如何保留历史附件的引用，并在模型请求过大时重试。"
kind: "package-reference"
---

# @deepseek-ai/dsh-compaction-image-offload

[English](README.md) | 中文

## 概述

智能体将新图片发给模型，原件保存在附件存储中。下一步开始前，最近一次助手回复之前的图片会转成文本引用，连续调用工具时也一样。获授权的工具可以重新读取原图。其他上传文件从第一次请求起就以文本引用提供给模型。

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

随附的 `dsh` 基础配置已挂载本插件，无需设置。上传的图片和工具返回的图片遵循同一规则。若适配器要求减少图片或服务器返回 HTTP 413，图片在首次展示前就可能转为引用。其他请求失败时，尚未得到回复的图片仍可随下次请求发送。

### 最小可用组合

```yaml
- name: '@deepseek-ai/dsh-compaction-image-offload'
```

### 你可以观察到什么

每次决定追加一条 `image/offload` 事件，通过当前消息事件的序号和消息内从零开始的图片序号指定省略位置。消息事件和表层节点标识保持不变。agent 重试前会追加新的 `request/header`，标明新的消息序列。摘要重试保留在同一对压缩标记内。

### 失败与恢复

遇到带 `offloadImages` 的 `IMAGE_OFFLOAD_REQUIRED` 时，插件按请求顺序将指定数量的输入图片转为引用。遇到 HTTP 413 时，插件将请求中剩余的输入图片全部转为引用并重试一次。没有可转的图片时，交由常规错误处理。两种恢复都不占提供方重试预算。记录前取消不会更改选择，记录后取消会停止重试并保留引用。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部——点击展开</summary>

本包拥有事件声明、引用校验、不可变图片投影、选图和重试策略。它在接受图片省略事件前向 Session 注册 `imageOffloadProjection`。相同的浏览器安全处理器通过 `./projection` 导出，供独立回放使用，当前格式目录为离线读取器装配该处理器。缺少注册时拒绝实时恢复，卸载已经使用的处理器后拒绝继续派生消息。token 测量应用同一份选择，不依赖替换影子价格。

摘要失败使用同步的 `compaction/summary-error` waterfall。插件只在传入的摘要选区内选图，记录省略后返回 true。压缩后端重新派生该选区并计价，然后重试。每次重试都会继续省略保留的图片，没有可省略的位置时结束恢复。取消或无关的选区变更会使摘要失败。已经记录的省略在后续失败或取消后仍然有效。

纯投影在 Session 提交事件前拒绝无效或重复省略的图片引用，执行器不维护独立可变的省略状态。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [compaction seam](../compaction/README.zh.md)，相邻的摘要和文本剪枝操作。
- [compaction-tool-result-pruner](../compaction-tool-result-pruner/README.zh.md)，保留图片选择并修剪工具输出的兄弟执行器。
- [dsh-llm](../../llm/llm/README.zh.md)——`ImageBlock.offloaded`、`IMAGE_OFFLOAD_REQUIRED` 与占位投影。
- [llm-deepseek 适配器](../../llm/llm-deepseek/README.zh.md)与 [llm-pi-ai 适配器](../../llm/llm-pi-ai/README.zh.md)——上报省略数量的路由预算。

-----

<a id="model-experience"></a>
## 模型体验

### 已省略的请求图片

#### 模型看到的内容

每个选中的图片出现位置以占位文本（`offloadedImageText`）到达模型，文本注明附件及其可用只读路径，未选中的位置仍是图片。选择在后续请求中持续生效。新的工具读取可以引入同一附件的新出现位置，不会恢复旧位置。

#### Token 影响

被省略的出现位置只花费占位文本，不再花费视觉 token。token meter 为每个节点定价时应用日志记录的选择。仅针对引用的启发式计数不计入省略元数据。

#### KV Cache 影响

一次选择把较早的图片换成占位文本，该请求的提供方缓存复用因此止于第一张被修改的图片。所选位置之后仍保持省略。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **被省略的图片不会自动回归**——更大的预算、更大的路由或 compaction 降低总量都不会移除标记；恢复手段是占位文本中的只读路径。
- **首次请求仍可能超限。** 如果仅文本和引用就超过限制，调用方还需缩小请求。
- **单独发起的摘要可能早于下一步。** 此时摘要仍可能包含最近的图片。请求遭拒时，只处理摘要选区内的图片。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作背景——点击展开</summary>

本开发备注是非权威的工作背景：给维护者的备注和未决问题。已交付的行为与被接受的理由见上文各节和包代码。

- 产生 `IMAGE_OFFLOAD_REQUIRED` 的路由本地字节检查是过渡实现：provider 自己报告无法缓存的图片之后，adapter 把该报告换算成数量，本执行器保持不变。

</details>
