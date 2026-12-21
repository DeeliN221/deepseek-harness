---
kind: upgrade-guide
description: "The Web model menu drops Agent teamwork and Async dispatch, and the /async-dispatch command no longer sets a dispatch preference."
---

# Delegation without model menu switches

English | [中文](guide.zh.md)

## Change

The Web model menu no longer offers **Agent teamwork** or **Async dispatch**. Ordinary subagent delegation works without either switch. Existing Sessions retain their saved Team mode and shared tasks. New root Sessions default to Team mode off.

The Host no longer registers `/async-dispatch` or adds dispatch instructions to model requests based on `asyncDispatch`. Older clients can still read the historical selection. Session logs need no conversion.

## Migration

1. Remove `/async-dispatch on` and `/async-dispatch off` from shortcuts and scripts. If a task requires a particular form of delegation, describe it in your message. Clients can omit `asyncDispatch` from `session/prompt` requests.
2. If you use the shared task board, keep your saved Team selection. To change it, clients can call `remote.agentTeams.setEnabled` with the root Session’s `agentId` and a boolean `enabled`. There is no `/team` command. For new root Sessions, see [Team defaults](../../../../packages/team/agent-team/README.md#use-this-package).
3. Reload the Web app and confirm that both switches are absent. Reopen a Team-enabled root Session with existing tasks and check **Shared tasks** in the Session panel.
