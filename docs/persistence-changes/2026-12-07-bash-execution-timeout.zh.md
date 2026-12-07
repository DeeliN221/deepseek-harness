---
description: "记录有界 Bash 执行、资源状态未知与持久化超时恢复。"
kind: persistence-change
---

# 2026-12-07-bash-execution-timeout

[English](2026-12-07-bash-execution-timeout.md) | 中文

## 概述

增加必需的 Bash 执行身份与前台超时事件、必需的任务期限与资源状态未知事件，以及任务注册、结算和回调快照中可选的执行预算与停止确认元数据。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-bash-execution-timeout
baseline: false
changes:
  - root: "event:bash/execution-registered"
    previous: null
    after: "80f06aedf175b383b02072459413973910ac17de3e8b013690dbde25922e8b58"
    decision: same-version
  - root: "event:bash/execution-timeout"
    previous: null
    after: "a7022706eb27f48141fe006645295f6e7d7d140a8a2f0d9e246940e453a2597e"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-02-callback-bounded-output"
    after: "5274363173d06e6132bf8e7a89e141727a910340162bc6ef11446824b99976a8"
    decision: same-version
  - root: "event:job/callback-collection"
    previous: "2026-12-02-callback-bounded-output"
    after: "f4be3c18889b3b6116580e18bd880a312232c9be59354b552e6f1d8ec40c04af"
    decision: same-version
  - root: "event:job/execution-timeout"
    previous: null
    after: "48064fbc4a16f828d9082d896ab261fc6ffbff95198285489770dc27b067f019"
    decision: same-version
  - root: "event:job/registered"
    previous: "2026-09-30-job-session-lifecycle"
    after: "cb685a5443e3e748e74dab7686386b1063f24fc1e3f3609abc8ffec3e05d006d"
    decision: same-version
  - root: "event:job/resources-unconfirmed"
    previous: null
    after: "c026d12b8635491eb5ab4d071d5a9b2a46e2b80d7111696915ac0d77d7333dfc"
    decision: same-version
  - root: "event:job/settled"
    previous: "2026-09-30-job-session-lifecycle"
    after: "c01e9dddba6328bd01786a6ba2f0affb4db119ba9592d7ca353f10dd5b9c0e98"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

没有预算元数据的既有记录保持原义。当前读取器从必需事件回放恢复计数与资源状态未知事实，并在用户输入和重载后保留未确认工作。不认识这些事件判别值的读取器会在继续执行前拒绝受影响日志，不会静默丢弃恢复限制。注册、结算及回调中的可选字段保持缺失语义；它们不会授权叠加执行。既有来源元数据仍由会话读取器保留。会话头、事件信封与已定稿基线保持不变。回调检查点版本 9 会重建本地缓存。本记录仅确认八个 Bash／任务根；既有且无关的收件箱历史分叉仍由全局检查独立报告。

<a id="verification"></a>
## 验证

任务行为测试 251 项通过。Bash 准入测试覆盖晋升不续期、显式后台到期、准备取消、受管范围确认、前台超时计数、目标端到期结算、拒绝原样命令、请求上限、用户重置与检查点／后缀回放。真实无界面 CLI 回放验证到期、拒绝同操作以及小范围恢复成功；TypeScript SDK Bash 回放与 Python SDK 期限／状态未知输出检查通过。范围内历史验证将八个完整后继 schema 与实际逐根前序记录比较，不修改既有分叉或任何已定稿记录。完整 build:artifacts 及其后的 build:check 通过。

<a id="dev-note"></a>
## 开发备注

无。
