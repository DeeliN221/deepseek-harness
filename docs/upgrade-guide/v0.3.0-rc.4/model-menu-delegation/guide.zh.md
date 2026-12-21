---
kind: upgrade-guide
description: "Web 模型菜单移除「智能体团队协作」和「后台派发」，/async-dispatch 命令也不再设置派发偏好。"
---

# 直接委派任务，无需切换模型菜单选项

[English](guide.md) | 中文

## 变更

Web 模型菜单移除了「智能体团队协作」和「后台派发」。委派普通 subagent 无需开启这两个开关。已有会话保留已保存的 Team 模式和共享任务。新根会话默认关闭 Team 模式。

Host 不再注册 `/async-dispatch`，也不再根据 `asyncDispatch` 向模型请求添加派发指令。旧客户端仍可读取历史选择。会话日志无需转换。

## 迁移

1. 从快捷指令和脚本中移除 `/async-dispatch on` 和 `/async-dispatch off`。若任务对委派方式有特定要求，直接在消息中说明。客户端发送 `session/prompt` 请求时可省略 `asyncDispatch`。
2. 使用共享任务板的会话可沿用已保存的 Team 模式。如需更改，客户端可调用 `remote.agentTeams.setEnabled`，传入根会话的 `agentId` 和布尔值 `enabled`。系统不提供 `/team` 命令。新根会话的设置见 [Team 默认值](../../../../packages/team/agent-team/README.zh.md#use-this-package)。
3. 刷新 Web 页面，确认模型菜单中已没有这两个开关。重新打开已开启 Team 模式且有任务的根会话，在会话面板的「共享任务」中核对原有任务。
