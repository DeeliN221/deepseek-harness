---
description: "集合身份、profile 摘要、设备白名单子集与切换台账，用来证明两台 DSH 运行的是同一个 release set。"
kind: "package-reference"
---

# @deepseek-ai/dsh-release-ledger

[English](README.md) | 中文

## 概述

调用方可以给一个 release set 命名、对 profile 快照取摘要、判断某台设备实际加载了哪些包、从发布物物化一个集合、判定一次切换是否成功，以及读取切换历史。两台设备的集合身份相同、白名单差异仅存在于各自删掉的插件时，即可认为一致。这里全部是纯逻辑：文件内容以字符串传入，宿主副作用以注入函数传入。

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

### 命名并比较集合

`releaseSetId()` 把产品版本与源提交、profile 摘要的短前缀拼在一起，读者肉眼即可比较两台设备，不必逐个比对清单。

```ts
import { releaseSetId } from '@deepseek-ai/dsh-release-ledger'

const id = releaseSetId('0.2.18', sourceCommit, profileSha256)
```

### 按白名单做减法而不凭空新增

`admittedPlugins()` 按清单顺序返回该设备实际加载的包；`filteredPlugins()` 列出被去掉的包。若白名单放行了集合里没有的包，直接抛错——那是分叉，不是本地选择。

### 记录一次切换

`performSwitch()` 会激活集合、重启、观测；观测不通过时指回上一组。每次尝试都通过 `appendEntry()` 追加一条记录；`currentSet()` 与 `previousSet()` 从这段历史推导位置，不另行保存状态。

-----

## 理解实现

<a id="understand-the-implementation"></a>

求值顺序本身就是设计。`evaluateGate()` 在一项失败后仍会跑完六项，使回滚报告一次列出全部问题；`effectiveSet()` 读的是结果而不是目标，所以失败不会被误当成已提交。`materializeSet()` 只写一次，并用 `loadSet()` 读回校验——摘要与实际字节不符的目录会被拒绝。

-----

## 延伸阅读

<a id="further-exploration"></a>

- [切换事务](src/switch.ts) 说明为什么激活与重启要拆成两步。
- [落盘清单](src/inventory.ts) 说明一个目录在什么条件下会拒绝成为集合。

-----

## 模型体验

<a id="model-experience"></a>

无，因为Release bookkeeping over file digests contributes no model input。

#### KV Cache 影响

无；这里不修改模型请求。

## 已知限制与待办

<a id="known-limitations-and-deferred-work"></a>

- **回滚恢复的是进程，不是世界**：指回旧集合并重启只能证明旧集合的宿主能起来，不能证明新集合写下的数据仍可读。
- **`link:` 依赖不在摘要内**：集合记录的是 profile 文件，不包括被链接目录的内容；这些必须收编或标注为不受管。
- **物化只复制字节，未逐个复核 tarball**：清单里带着发布物自身的摘要可供比对，逐包重算留作后续。

### 开发备注

<a id="dev-note"></a>

测试固定时钟、让第二次重启失败、并脚本化探测，因此事务的每个分支都不需要真实宿主即可覆盖。
