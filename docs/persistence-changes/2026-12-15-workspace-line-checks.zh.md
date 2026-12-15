---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-workspace-line-checks

[English](2026-12-15-workspace-line-checks.md) | 中文

## 概述

工作区改动事件可为工作目录下唯一的非空新增行保存文件索引、原行号与 SHA-256 摘要。每个事件最多保存 768 条，不另存文本副本。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-workspace-line-checks
baseline: false
changes:
  - root: "event:workspace/changes"
    previous: "2026-12-15-integrated-session-metadata"
    after: "06e5c5d1f042f8e817b82643c4eda692b30a362d2e5bf48708047938434aafbe"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

不了解该可选字段的读取器仍可显示改动摘要。历史事件没有行摘要时不提供匹配结果。Host 仅在所属会话的原目录核对，不恢复旧快照。

<a id="verification"></a>
## 验证

工作区改动与 Web 交付物相关的 304 项测试通过，涵盖历史摘要读取、重复行与移位行，以及拒绝继承事件。

<a id="dev-note"></a>
## 开发备注

无。
