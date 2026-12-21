---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-subagent-external-status

[English](2026-12-21-subagent-external-status.md) | 中文

## 概述

父会话通过 `subagent/external-status` 记录外部子智能体每次运行的状态。事件必填字段为 `childId`、`runId` 和 `status`。写入格式保持 V4。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-subagent-external-status
baseline: false
changes:
  - root: "event:subagent/external-status"
    previous: null
    after: "c534c9947eefb82d8a063c5c9d432ed7f1e580064db1cdf783783e0f5a64141f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新读取器恢复历史 `subagent/catalog` 条目时，若没有状态事件，就不推断运行结果。`running` 事件标识本次运行，终态事件记录 `succeeded`、`failed` 或 `cancelled`。旧版 V4 读取器在恢复会话或追加记录前拒绝未知的必需事件。JSONL 恢复流程保留完整日志。

<a id="verification"></a>
## 验证

使用 `pnpm exec vitest run --no-cache` 运行子智能体目录、V4 编解码、校验、开放事件集合、SQLite 关联关系及 JSONL 当前事件准入测试，共 97 项通过。目录测试覆盖历史子智能体和运行结果。JSONL 测试确认拒绝读取后原始字节保持不变。

<a id="dev-note"></a>
## 开发备注

无。
