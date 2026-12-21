---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-night-mode-goal

[English](2026-12-21-night-mode-goal.md) | 中文

## 概述

新增持久的 goal/night 会话事件，用于夜间模式声明、跳过记录与晨间交接；并在 compaction/summary 上记录可选的 reasoningEffort 与 fast 控制项。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-night-mode-goal
baseline: false
changes:
  - root: "event:compaction/summary"
    previous: "2026-09-16-session-format-v4"
    after: "235f2803b020394c82eb465e13a1b0615c25cff1ad4a909e8675c271e0e3f6fe"
    decision: same-version
  - root: "event:goal/night"
    previous: null
    after: "04554addcc241d2cd45103d0ea5eb4c6f0b430bdbabe94e7e87cdc32ef179d2a"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

现有的 goal/change、goal 投影与 compaction/summary 记录保持不变且可继续读取；缺少夜间状态时沿用原有 goal 行为，旧 compaction/summary 载荷省略新增的可选控制项。新版本读取方可从 goal/night 事件重建夜间状态，并按当前 goal revision 与运行 id 校验。旧版本读取方在执行与尾部修复前会拒绝包含未知必需 goal/night 事件的 Session，并忽略 compaction/summary 新增的两个可选字段，同时保留已记录的摘要事实。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/goal packages/compaction/compaction-basic/tests：11 个文件、400 个测试通过。pnpm exec tsc -b tsconfig.host.json 与 tsconfig.client.json：通过。pnpm exec tsc -b packages/goal/goal/tsconfig.json packages/goal/goal-round-driver/tsconfig.json packages/goal/tool-goal/tsconfig.json packages/goal/command-goal/tsconfig.json packages/compaction/compaction-basic/tsconfig.json：通过。pnpm run doc-typecheck：通过。对改动源码目录运行 pnpm exec oxlint --deny-warnings：0 警告、0 错误。pnpm run verify-persistence-changes、verify-persistence-catalog、verify-cordis-catalog、verify-tool-catalog、verify-config-catalog、verify-persistence-formats：通过。

<a id="dev-note"></a>
## 开发备注

无。
