---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-20-snapshot-prune

[English](2026-12-20-snapshot-prune.md) | 中文

## 概述

来源为 `snapshot-prune` 的空开发者消息从模型请求中移除过期的技能目录或运行信息。会话日志仍保留原始消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-20-snapshot-prune
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-15-integrated-session-metadata"
    after: "c6f9103c516229a070ab263764674bd9030865cf97b13a547a9327d20cb4ab3d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-15-integrated-session-metadata"
    after: "25715bb47e23868b7b0effedfba690e9e9fd1aefbcc33ad3f25987e134ab89d8"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-15-integrated-session-metadata"
    after: "03a09e357814018ef58844d01819513ce3a8f9cffa49da675c2c82a384edb6b6"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-15-integrated-session-metadata"
    after: "afed1fcfc48588bb1e47f7b059bff834115c8ac4e3c4fcd8963bbcc848d76a82"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-15-integrated-session-metadata"
    after: "65827f6af28881c7f238d0d437fd50f680ccdeddccf60e091b2abe41a89a446c"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧版读取器已按 `surfaceOp` 应用替换，生成请求时会跳过空开发者消息，无需识别新来源。新版读取器从旧会话恢复仍可见的消息，接收请求时移除过期版本。既有事件与来源的含义不变。

<a id="verification"></a>
## 验证

压缩插件加载测试恢复了交错的技能目录和运行信息，核对消息及词元计量，重放后未重复写入替换。智能体循环测试覆盖了重试，会话存储测试覆盖了空开发者消息的重放。

<a id="dev-note"></a>
## 开发备注

无。
