---
kind: upgrade-guide
description: "将 Bash 默认执行期限限定于纯搜索命令，并按需要迁移显式配置的全局期限。"
---

# Bash 搜索执行期限

[English](guide.md) | 中文

## 变更

默认 600 秒总执行期限适用于可识别的纯搜索命令。其他后台及晋升任务可运行到完成或取消，除非部署显式配置 `executionTimeoutMs`。搜索恢复上限约束后续搜索。执行资源释放未确认时，仍会阻止更多 Bash 命令。

## 迁移

1. 检查活动 profile 的 `cordis.patch.yml` 和 overlay 中生效的 `@deepseek-ai/dsh-tool-bash` 配置。若已有 `executionTimeoutMs: 600000` 旨在限制搜索，将其替换为 `scanExecutionTimeoutMs: 600000`。省略 `executionTimeoutMs` 可让普通任务继续运行。所有命令均需要总期限的部署应保留该字段。
2. 长时间运行的开发、构建和测试命令采用后台执行。仅前台执行及远程前台调用保留已解析的超时行为。生效的 `run_in_background` 参数描述给出搜索与普通任务期限。
