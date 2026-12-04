---
kind: upgrade-guide
description: "外部 ACP 驱动器从 Host 工厂获取注册作用域和事件分发器。"
---

# 外部 ACP 驱动器使用 Host 运行时

[English](guide.md) | 中文

## 变更

外部 ACP 驱动器的构造器接收 `AgentDriverInput.runtime`。其中的作用域与事件操作属于 Host，即使插件独立安装了一份核心包，驱动器的注册仍归属于正确的智能体。从插件自身包副本构造这些操作，可能把提示词贡献注册到全局，并在创建第二个 ACP 智能体时失败。

更新后的 ACP 插件要求 Host 提供这项运行时能力，否则会拒绝创建驱动器。请配套更新 Host 与 ACP 插件。已有 Session 数据和原生 LLM 驱动器无需转换。

Host 的完成自检还要求驱动器显式声明 `AgentDriver.capabilities.hostTools`。原生循环声明此能力；工厂捕获所构造驱动器的声明后，`ctx.agents.supportsHostTools(agent)` 只认可该智能体的精确存活注册。缺失声明、未知智能体和失效引用均不具备此能力。没有 Host 工具桥接的驱动器不会收到 `turn_status` 指引、该工具的准入或自动自检请求，成功答复可以正常结束；原生自检和目标调度保留原有行为。

## 迁移

1. 安装配套发布的 Host 与 ACP 插件，并保留上一组配套版本作为回滚点。只在旧 Host 上安装新版插件，会使 ACP 创建不可用。
2. 独立维护驱动器时，在构造器中使用 `input.runtime.createScope(this)` 和 `input.runtime.agentEvents(this)`，将创建的作用域作为驱动器的 `scope` 返回。从构造依赖中移除插件自身的作用域与事件工厂，保留无关的消息和流辅助函数。完整契约见[驱动器输入声明](../../../../packages/core/agent/src/runtime-types.ts)。
3. 在隔离 Host 中同时保留两个 ACP 智能体，再销毁并重建其中一个。确认每个智能体独享文件引用提示词、工具和事件监听器，且同一作用域内重复注册名称仍会抛错。
4. 在正常 Web profile 中向 AGY 和 Copilot 发送请求。每条答复必须自然结束、不产生额外 `turn-guard` 请求，后续用户消息仍可执行。独立驱动器只有在确实提供 Host 工具声明及分发路径后才能声明 `hostTools: true`；仅有执行标签或工具名称不代表具备该能力。
