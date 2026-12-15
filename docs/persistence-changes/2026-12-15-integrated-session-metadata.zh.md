---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-integrated-session-metadata

[English](2026-12-15-integrated-session-metadata.md) | 中文

## 概述

对齐目录中的任务会话来源、消息来源和提示词分段信息、回调消息、快速模型选项与工作区改动摘要。按合入顺序将异步派发声明接在最新提醒声明之后。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-integrated-session-metadata
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-12-03-session-origin-rewind"
    after: "d49367d4b7a7d0fde312d4b0d23bddc688134cad70359c3f35e34fdb346d76c9"
    decision: same-version
  - root: "SessionHeader"
    previous: "2026-12-03-session-origin-rewind"
    after: "25f4804b56ce20321012887c07f885d0d2c69cfb982cbf3d75385c093ed5fbee"
    decision: same-version
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-02-callback-bounded-output"
    after: "175309f83b4493e84708344bd072ad91f0885212f4f91c2fbc41eba4be6059ec"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-02-callback-bounded-output"
    after: "98c1db28897ef3d87aa5b4c8b2257d15c778e496822ceeb9c42c7dada7a0d569"
    decision: same-version
  - root: "event:job/callback"
    previous: "2026-12-07-bash-execution-timeout"
    after: "a5c261c8c3d96f5b8e7d720e7369f8b35fd4f7b4e276b5a93bf6105be34e76d6"
    decision: same-version
  - root: "event:model/selection"
    previous: "2026-11-23-acp-execution-events"
    after: "24ff6c0c89dd3b0b54df6cf47cbee5e37dc4ebf42bdb5423e21cc78e20373dd2"
    decision: same-version
  - root: "event:request/header"
    previous: "2026-09-16-session-format-v4"
    after: "aac97f2a09ec405707ba46a15946d7be8769035af8c88292ae0040e6ea393409"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-02-callback-bounded-output"
    after: "52014fc16523c82f0c7aae39fd31ce2bdf5600618498007f96ca5a6050ee57f4"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-02-callback-bounded-output"
    after: "aead2d177d05ee72653dff4224fa37a2d6ff953bbb19a3cc36cd02c3228d995e"
    decision: same-version
  - root: "event:workspace/changes"
    previous: "2026-09-14-workspace-changes-event"
    after: "29d7190dc5e19467d72f9ef069d4962585216fd51709c54e8cd7a647565388ad"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

会话与 JSONL 校验器接受已有来源。不认识任务来源的旧读取器拒绝相应的头记录。新增来源随消息内容标注出处。旧记录可缺少提示词详情、快速选项与改动摘要。不了解这些字段的读取器保留消息内容，忽略额外信息。

<a id="verification"></a>
## 验证

在加入逐行核对前，比较了主线源码与目录，核对了会话与 JSONL 读取器对来源的校验，以及异步派发声明中的四个共用消息根。

<a id="dev-note"></a>
## 开发备注

无。
