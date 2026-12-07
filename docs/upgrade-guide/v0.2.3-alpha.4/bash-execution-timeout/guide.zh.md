---
kind: upgrade-guide
description: "Bash 后台任务新增总执行期限与持久化超时恢复上限，自定义 shell 提供方必须确认受管进程范围已释放。"
---

# Bash 执行具有总期限

[English](guide.md) | 中文

## 变更

显式后台 Bash 命令与晋升为任务的前台命令此前没有总执行期限。现在它们共享 `dsh-tool-bash` 的 `executionTimeoutMs`，默认 600000 毫秒，包含准备与前台等待。晋升保留剩余预算。不通过任务晋升的前台执行取执行器解析出的超时与此预算的较小值；远程前台调用保留到期杀停行为，不晋升。

已注册任务的执行期限到期与普通前台超时结果计数跨重载持久化。默认允许每个命令／目录／环境超时一次，每次已接纳用户请求累计超时三次。达到任一上限后拒绝后续 Bash 恢复；独立的非 Bash 工作可以继续。接纳 `source.kind: user` 的消息会重置计数，但不会解除尚未确认停止的任务阻塞。没有注册任务的普通前台超时结果也计入这些次数。

Bash 工具现在要求 `sessionProjections`。自定义 `ShellProcess` 提供方必须实现 `waitForExit(): Promise<void>`，确认提供方受管进程范围已空。直接命令的 `done` 不证明后代已释放。未确认的释放会保留 `stopping` 容量并收到持久化诊断；不得因此叠加重启同操作。 执行环境 Bash 还携带目标端本地预算。`env.exec()` 在直接子进程退出后回收受管进程组的剩余成员；该组中的辅助进程不能超出调用存活。确认取消后的消息为 “all managed process ranges stopped”。逃逸出受管范围的后代不在此保证内。

## 迁移

1. 检查 profile 的 `cordis.patch.yml` 与所选 overlay 中生效的 `@deepseek-ai/dsh-tool-bash` 行。默认值不适合部署时，显式配置 `executionTimeoutMs`、`maxTimeoutsPerCommand` 与 `maxTimeoutsPerRequest`。值必须为正整数；执行期限不超过 2147483647 毫秒。长构建、安装、迁移、下载及 watcher/server 进程可能需要更大的部署预算或另一种执行方式。模型提高 `timeoutMs` 不会延长此期限。
2. 检查设置 180 秒 CPU 限制或 `promoteOnTimeout: false` 的 macOS overlay。CPU 时间与墙钟时间是独立限制；任一 overlay 都可能让工作在新默认期限前停止。保留有意施加的限制，或更新部署 overlay 以启用晋升并采用预期的总墙钟预算。不要假设升级会改变本地覆盖值。
3. 对自定义组合，在 Bash 工具既有服务之外提供 `@deepseek-ai/dsh-session-projection`。自定义 shell 提供方应使用 subprocess 提供方的受管范围确认实现 `waitForExit()`，并传递观察失败。任务生产方必须保留未确认资源释放的工作，不能报告完成。
4. 在隔离测试组合中配置较短执行预算并验证：前台等待能够晋升，晋升不会重新开始预算，显式后台工作到达同一期限，重复执行已耗尽期限的命令会被拒绝。确认超时通知写明部分输出与释放状态。在提交新输入或发起进一步执行前，先诊断未确认的工作。
