---
description: "把 systemd 用户单元固定到某个 release set，并用浏览器同样的 loopback 面观测重启后的宿主。"
kind: "package-library"
---

# @deepseek-ai/dsh-release-switcher

[English](README.md) | 中文

## 概要

调用方可以把 DSH 的 systemd 用户单元指向另一个 release set，然后确认起来的宿主确实可用。改写只动决定"哪个构建会启动"的两条指令，缺任一条即拒绝。探测走 loopback 监听、launch token、一次真实图片上传，以及页面自身的预载列表。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

## 使用本包

<a id="use-this-package"></a>

### 驱动一次切换

`systemdRuntime()` 返回切换事务需要的运行时：激活、重启、探测与时钟。命令执行器与探测均为注入，测试里不需要真实服务管理器。

```ts
import { systemdRuntime } from '@deepseek-ai/dsh-release-switcher'

const runtime = systemdRuntime({ unitPath, unitName: 'dsh', run, probe })
```

### 观测重启后的宿主

`createProbe()` 填充健康门的观测：匿名请求必须被拒、launch token 必须换到 Cookie、真实 PNG 必须上传成功并带回宽高、页面预载的每个 combo 必须返回 200。

-----

## 理解实现

<a id="understand-the-implementation"></a>

激活与重启刻意分成两次调用：「写不进 unit」是一次被拒绝的切换，而「新构建没起来」才需要回滚。unit 通过在同目录写入再 rename 替换，因此写一半不会留下两个版本都起不来的文件。

-----

## 延伸阅读

<a id="further-exploration"></a>

- [单元改写](src/unit.ts) 列出那两条指令以及为什么两条都要改。
- [探测](src/probe.ts) 说明为什么插件状态从 loader 读而不走 HTTP。

-----

## 模型体验

<a id="model-experience"></a>

无，因为Rewrites a systemd unit and observes the loopback listener without contributing model input。

#### KV Cache 影响

无；这里不修改模型请求。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

- **只处理用户单元**：系统级单元或容器重启不在范围内。
- **探测需要 launch token**：宿主如何获得它由调用方负责。
- **上传探测会写一个一次性会话**：由调用方清理，本包不负责。

### 开发说明

<a id="dev-note"></a>

命令执行器、探测与时钟全部注入；测试直接断言 systemctl 的调用序列与磁盘上留下的文件。
