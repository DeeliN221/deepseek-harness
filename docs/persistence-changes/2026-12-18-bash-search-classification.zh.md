---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-bash-search-classification

[English](2026-12-18-bash-search-classification.md) | 中文

## 概述

可选字段记录已准入的 Bash 任务是否仅由搜索与输出过滤构成。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-bash-search-classification
baseline: false
changes:
  - root: "event:bash/execution-registered"
    previous: "2026-12-07-bash-execution-timeout"
    after: "9e8ea6aaa820ada4f0bbf1f177828ef6306b93e772e5dc774c97e3812a7b5e10"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

既有 Session 记录可省略 searchOnly。读取时依据已记录的任务标签判断历史任务类别，早期前台超时标记仍计入搜索恢复。新登记在任务结算前记录实际类别，避免缩短后的任务标签改变恢复准入。Session 版本与现有判别字段保持一致。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/shell/tool-bash/tests：307 项测试通过，涵盖历史事件回放、标签截断时的显式类别，以及检查点后缀回放。

<a id="dev-note"></a>
## 开发备注

无。
