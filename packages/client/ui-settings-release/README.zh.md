---
description: "设置页一行，显示本机发布集合、回退目标以及可切换的集合。"
kind: "package-library"
---

# @deepseek-ai/dsh-client-ui-settings-release

[English](README.md) | 中文

## 概要

读者可以看到本机运行的是哪个发布集合、一键回退会回到哪个集合，以及磁盘上有哪些集合并标注是否验证过。这一行会把不可用集合和无法解析的历史行如实列出，而不是隐藏。它只读取一个已鉴权的状态路由，不做任何修改。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

## 使用本包

### 读取发布位置

在 web profile 中与设置页一起挂载；它会在 `settings.general.item` 注册一行，并在首次渲染时请求 `api/release/status`。

### 这一行显示什么

当前集合及其身份、回退目标、最多五个集合及验证标记、所有不是可用集合的目录，以及所有无法解析的台账行。

-----

## 理解实现

读取失败会渲染成错误而不是空列表。台账读不出来，恰恰是"这里没有版本"会成为谎话的情形，而面板存在的意义就是让漂移可见。

-----

## 延伸阅读

- [这一行](src/client/ReleaseRow.tsx)列出读取状态。
- [状态路由](../../release/release-switcher/src/http-route.ts)：提供数据的宿主包。

-----

## 模型体验

无，因为读取发布位置不贡献模型输入。

#### KV Cache 影响

无；这里不修改模型请求。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

- **只读**：切换会重启渲染这一行的进程，因此后续增量通过排队意图来驱动。
- **仅英文与中文**：其他语言回落到英文文案。
- **单设备**：跨设备对比视图不在这一行范围内。

### 开发说明

<a id="dev-note"></a>

这一行每次挂载只保留一个读取状态，设置页卸载时取消请求。
