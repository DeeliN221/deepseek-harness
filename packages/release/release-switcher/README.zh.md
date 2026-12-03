---
description: "把 systemd 用户单元固定到某个 release set，并用浏览器同样的 loopback 面观测重启后的宿主。"
kind: "package-reference"
---

# @deepseek-ai/dsh-release-switcher

[English](README.md) | 中文

## 概述

调用方可以把 DSH 的 systemd 用户单元指向另一个 release set，然后确认起来的宿主确实可用。改写只动决定"哪个构建会启动"的两条指令，缺任一条即拒绝。探测走 loopback 监听、launch token、一次真实图片上传，以及页面自身的预载列表。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

## 使用本包

<a id="use-this-package"></a>

### 驱动一次切换

`systemdRuntime()` 返回切换事务需要的运行时：激活、重启、探测与时钟。命令执行器与探测均为注入，测试里不需要真实服务管理器。

```ts
import { systemdRuntime } from '@deepseek-ai/dsh-release-switcher'

const runtime = systemdRuntime({
  unitPath: '/etc/systemd/system/dsh.service',
  unitName: 'dsh',
  run: async () => ({ code: 0, stdout: '', stderr: '' }),
  probe: async () => ({
    version: '0.2.18',
    localPort401: true,
    processPath: '/opt/dsh/0.2.18/dsh',
    requiredPluginsActive: true,
    imageUploadOk: true,
    clientBundlesOk: true,
  }),
})
```

### 观测重启后的宿主

`createProbe()` 填充健康门的观测：匿名请求必须被拒、launch token 必须换到 Cookie、真实 PNG 必须上传成功并带回宽高、页面预载的每个 combo 必须返回 200。

### 让切换跨过它自己造成的重启

回答切换请求的进程无法同时报告切换结果，所以事务拆成三段：

1. `applySwitch()` 把 unit 固定到目标集合并重启。两步中任一步被拒都会记一条 `failed` 台账，而不是重启。
2. `resumeOnStartup()` 在每次启动发现意图时运行：判定起起来的宿主，要么提交，要么把意图改写为回滚并再次重启。
3. `createSelfProbe()` 从重启后的进程内部提供该判定：loopback 监听、launcher 写下的 launch token、一次真实上传、页面自身的预载列表。

`activateUnit()` 与 `restartUnit()` 是两个阶段共用的设备副作用，systemctl scope 与命令执行器均为注入。

-----

## 理解实现

<a id="understand-the-implementation"></a>

激活与重启刻意分成两次调用：「写不进 unit」是一次被拒绝的切换，而「新构建没起来」才需要回滚。unit 通过在同目录写入再 rename 替换，因此写一半不会留下两个版本都起不来的文件。

-----

## 延伸阅读

<a id="further-exploration"></a>

- [单元改写](src/unit.ts) 列出那两条指令以及为什么两条都要改。
- [探测](src/probe.ts) 说明为什么插件状态从 loader 读而不走 HTTP。
- [驱动器](src/driver.ts) 说明为什么激活被拒时不能重启。
- [启动续跑](src/resume-boot.ts) 说明每一半各自写哪条台账。
- [自观测](src/self-probe.ts) 说明为什么每项检查都写进观测而不是抛错。

-----

## 模型体验

<a id="model-experience"></a>

无，因为Rewrites a systemd unit and observes the loopback listener without contributing model input。

#### KV Cache 影响

无；这里不修改模型请求。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

- **unit 必须带齐两条指令**：缺 `Environment=DSH_BIN=` 或 `ConditionPathExists=` 的 unit 会被拒绝而不是被猜。`user` 与 `system` 两种 scope 都能派发，但进程必须有权重启自己所在的 unit。
- **自观测需要 launch token 与探针会话**：`launchUrlFile` 与 `probeSessionId` 是配置项，因为证明不了自身 Web 面的宿主不该提交切换。
- **完全起不来的构建不由本包回滚**：启动续跑只在进程起来后才运行，崩溃循环需要进程之外的看门狗。
- **台账写入与清意图之间崩溃可能重复一条记录**：两次写是相邻的 await，意图里没有事务 ID 可供去重。
- **只有启动器存在时才允许切换**：激活前校验 `<setRoot>/dsh-launch`，缺它的集合被 pin 后两个构建都起不来。
- **目录名与集合身份不一致可以接受，台账指向的集合找不到则拒绝**：切换按 descriptor 解析每个集合的真实目录；台账点名的集合已不存在时拒绝切换，因为此时给不出回滚目标。

### 开发备注

<a id="dev-note"></a>

命令执行器、探测与时钟全部注入；测试直接断言 systemctl 的调用序列与磁盘上留下的文件。
