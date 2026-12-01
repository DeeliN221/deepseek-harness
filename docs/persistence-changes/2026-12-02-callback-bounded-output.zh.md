---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-02-callback-bounded-output

[English](2026-12-02-callback-bounded-output.md) | 中文

## 概述

新增必需的后台任务完成回调事件（`job/callback`、`job/callback-delivered`、`job/callback-wake`、`job/callback-collection`、`job/callback-preparation-failed`）、host-only 的 `tool-jobs/callbacks` 投影（`stateVersion: 7`），以及这些事件持久化的有界输出载荷。`job/callback` 与 `job/callback-collection` 新增可选 `truncation` 事实（`originalBytes`、`keptBytes`、`omittedBytes`，ring 已丢字节时另报累计 produced 总量（该量可大于本读原始量））；持久化 snapshot 的 `label`/`detail` 拷贝带显式省略标记设界，registry 原值保持原样。该事件族读取时为必需：恢复去重与唤醒预算依赖它，因此均不携带 `ignorable`。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-02-callback-bounded-output
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-23-session-async-dispatch"
    after: "582661c01adc5532b3d3b4efde4dcb00c4a76f9a079228c34c198a7f73d3e454"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-23-session-async-dispatch"
    after: "02bdf9302a024c84548200e29663392854a70c43ac45c1d6846797f8c95f9ca4"
    decision: same-version
  - root: "event:job/callback"
    previous: null
    after: "e41f4a4daf7e39aab8d73fdb3517399a498295d098021be600817326cf7ff737"
    decision: same-version
  - root: "event:job/callback-collection"
    previous: null
    after: "34d5ee57dbbf69a6a891e67bfa1f734f5f05f4b19f8b6bbbc3d4be8e7acebf26"
    decision: same-version
  - root: "event:job/callback-delivered"
    previous: null
    after: "e56cdc6ca9650309b25493bbcf6fc6e80092be265d9137596444fc322d2cb1f2"
    decision: same-version
  - root: "event:job/callback-preparation-failed"
    previous: null
    after: "ed8e7753b8e56faa8887461aa9102e84fc24fd8aa3bbfa9b488563cd188105ad"
    decision: same-version
  - root: "event:job/callback-wake"
    previous: null
    after: "6da2e28a12b2945941a82ac805b0dd12251375f7cd61bf262146be3a9adaf466"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-23-session-async-dispatch"
    after: "768900a1f1a9509aba5cee8f44074e4f2209a7f94e6a4fda4a9dc1213edd21c2"
    decision: same-version
  - root: "event:todo/write"
    previous: "2026-09-11-initial"
    after: "e5cfc5cd29f886bc8b691f2a7d35de0f35211b7f0c0e630973cd8892f082d100"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-23-session-async-dispatch"
    after: "8e6ce1ff81a7c9bd29fe3eeecaf9ed5765908ce60ab43c028f1836fb77bc4590"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

向前：本版本 reader 可打开没有回调事件的旧日志（空投影）以及没有 `jobId` 的旧 `user/message` 通知；新增 `truncation` 为可选字段，早前 callback 版本写入的事件仍可读。向后：Session 格式版本未变（`SESSION_FORMAT_VERSION` 4），但已发布 reader（0.2.16 与现网 0.2.18）都会以 `SessionFormatUnsupportedError` 拒绝上述所有事件，因为这些类型不在其 `KNOWN_SESSION_EVENT_TYPES` 中；该结论用各自 release 的 `validateStoredEvents` 实测，包含携带新 `truncation` 字段的事件数据，并以 `job/registered` 作为被接受的对照。因此含任一回调事件的 Session 不能被已发布 reader 读取，回滚只能使用新版本导出/迁移，或首次写入回调事件前的一致快照。回退后的 Session 仍可写；投影缓存版本变旧时旧构建忽略缓存、按事件折叠，不需要投影迁移。

<a id="verification"></a>
## 验证

真实 JSONL Session 测试覆盖：真实 45 秒后台命令结束后空闲唤醒且无需额外人类输入；两次进程级 SIGKILL 冷重开（通知只投递一次、撤回保持）；截断日志冷重开时返回已持久的有界文本与 `truncation` 事实而非缺失的原始输出；100 MB 流被配置上限截断（`retainBytes` 足够大以实际物化）；引号与控制字符载荷以 `JSON.stringify`（编码字节 oracle）度量，覆盖 producer cap 小于、等于、大于部署上限三档；2 MB kill reason 与 100 KB producer label；8 字节 producer cap 的事实可冷重开取回；`job/settled` 与 `job_list` 事件拷贝设界；以及 persistence/config/session-format catalog 校验、`pnpm run typecheck`（5/5）与 jobs/shell/session 全量回归。上述旧 reader 拒绝行为用已发布 0.2.16 与 0.2.18 实测。未验证物理断电、0.2.17 reader 与原生 PowerShell 集成，不作声明。

<a id="dev-note"></a>
## 开发备注

无。
