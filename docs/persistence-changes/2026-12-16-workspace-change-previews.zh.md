---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-16-workspace-change-previews

[English](2026-12-16-workspace-change-previews.md) | 中文

## 概述

已完成轮次可通过可选的 previews 字段记录各文件的对比引用或保存状态。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-workspace-change-previews
baseline: false
changes:
  - root: "event:workspace/changes"
    previous: "2026-12-15-workspace-line-checks"
    after: "4d511d703782c48800d6a6447f54a18a7debe98231473a1f1e4537e952db9d89"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧版读取方沿用原摘要，忽略 previews。没有该字段时，新版仍可列出文件并说明哪些对比不可用。恢复文件仍需实时快照。

<a id="verification"></a>
## 验证

workspace-changes 加载测试在会话释放后读取了已保存的对比。ui-deliverables 的 Host 测试读取了没有 previews 的旧摘要，并拒绝了继承的事件。

<a id="dev-note"></a>
## 开发备注

无。
