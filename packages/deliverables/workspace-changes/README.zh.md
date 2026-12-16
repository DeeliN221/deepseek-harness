---
description: "记录每轮改动的文件、增删行数和逐文件对比，说明快照覆盖范围、保存位置及恢复条件。"
kind: "package-reference"
---

# @deepseek-ai/dsh-workspace-changes

[English](README.md) | 中文

## 概述

查看每轮改动的文件、增删行数和前后对比。Web 版在 Host 重启后仍可显示已保存的对比。恢复文件需要本轮的原始快照。没有 Git 或仓库时，清单只列出文件工具的改动。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

正式提供的 Web bundle 挂载本插件。任何具备 `subprocess` 能力且 Host 上有 git 可执行文件的组合都可以挂载它：

```yaml
- name: '@deepseek-ai/dsh-workspace-changes'
  config:
    maxFiles: 50
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `timeoutMs` | `3000` | 单条 git 命令允许运行的毫秒数，超时则放弃本轮记录 |
| `outputMaxBytes` | `8388608` | 每条命令保留的 git 输出字节数，diff 列表更大时放弃本轮记录 |
| `maxFiles` | `50` | 单份摘要携带的最大文件数；`total` 仍报告完整数量 |
| `historyRoot` | 未设置 | 保存逐文件对比的私有绝对目录。Web 默认使用 `$DSH_HOME/workspace-changes` |
| `maxFileBytes` | `2097152` | 文件在文件工具编辑前后被捕获、或从快照读出做对比所允许的最大字节数；更大的文件不提供对比，其中在文件工具编辑前后被捕获的也不带行数 |
| `diffTimeoutMs` | `100` | 逐行对比允许运行的毫秒数，超时后退化为整文件替换 |

本插件需要 `subprocess` 与 `fs` 服务。有工作目录且不是子代理来源的 Session 都会被记录；子代理 Session 不记录。快照通过私有 index 写入 Session 自己拥有的临时对象目录，仓库自己的对象库以只读 alternate 的方式挂接；仓库的 index、对象、工作树和 ref 保持不变，用户此前未提交的改动也不会进入摘要。Session 释放时删除该目录。工作目录内的嵌套仓库和 submodule 记录为 gitlink，其内部改动不会出现。不在任何 git 仓库内的工作目录不做快照。没有 git 时——或者 macOS 上只有 `/usr/bin/git` 的开发者工具桩程序时——同样定位不到仓库，插件记录一次日志。两种情况下摘要都只列下文所述的文件工具编辑，并以工作目录作为工作区；shell 的改动不会出现。

在 `write`、`edit`、`apply_patch` 或有修改作用的 `str_replace_editor` 调用解析目标并取得修改防护之后，记录器在实际修改前把该文件复制到 Session 的临时目录，每轮每个路径只复制第一次，并记录每次文件工具改动后观察到的内容；记录时若文件仍存在还会再读一次。副本按其字节的 SHA-1 命名，相同内容只存一份。这一步不需要 git。仓库定位与显示路径跟随该轮开始时的工作目录；即使 Session 切换目录，文件捕获仍跟随该操作已解析的目标。快照覆盖到的路径保留 git 的行数；其余路径由副本提供，也就是匹配忽略模式的文件、仓库之外的文件，以及没有快照时的每一次文件工具编辑，行数来自两份副本的逐行对比，因此同一文件的重复编辑只计一次，文件工具编辑之后文件仍存在时 shell 改动也包含在内。记录时已消失的路径与最后一次文件工具改动观察到的内容对比，因此改动并入分支后删除 worktree 或分支时，这次编辑仍列为修改而不是删除；文件工具观察到的删除仍记为删除。记录时内容没有变化的路径不会列出。超过 `maxFileBytes` 的副本不会保存：该文件列出时带 `oversized`，没有行数；两侧都这么大的路径同样列出，因为没读过的内容永远不能认定为没有改动。只差一个末尾换行的路径对比为两侧相同，而 git 仍会把那一行计入行数。`/tmp` 与平台临时目录下的文件被排除，除非它们位于仓库内。快照覆盖范围之外只通过 shell 命令做出的改动不会被记录。

记录器跟随 Host 对 Session 目录的每次移动：Session 进入 worktree 之后运行的工具调用在该检出目录中拍快照，并以它为基准列出相对路径；已经开始的 turn 保留它开始时的目录。每个文件携带持久的 `path`——位于工作目录内时为相对路径，否则为绝对路径——以及用于排序和标签的 `display` 路径：相对路径，仓库内位于工作目录之上的文件为 `../` 路径，家目录下的文件为 `~` 路径，其余为绝对路径。文件按 `display` 的码元顺序排序，因此上级路径和绝对路径排在工作目录自身文件之前。`workspace/changes` 事件同时携带轮号与摘要本身，因此读取方可以只凭 Session 日志重建每一轮的改动；`ctx.workspaceChanges.summary(sessionId, seq)` 在本 Host 仍能作答时返回该摘要，Session 已释放或本 Host 进程从未记录时返回 undefined。`ctx.workspaceChanges.diff(sessionId, seq, index, signal)` 对比该下标所列的文件：从两棵快照树或两份副本得出带三行上下文的 hunk；git 报告为二进制或某一侧含 NUL 字节时返回 `binary`；某一侧超过 `maxFileBytes` 时返回 `oversized`。逐行对比运行超过 `diffTimeoutMs` 时退化为一个替换全部行的 hunk，并标记 `coarse`。`ctx.workspaceChanges.restore(sessionId, seq, indexes, options, signal)` 把它被要求的所列文件写回轮次开始时的内容：本轮创建的文件被删除，本轮删除的文件被重建；内容已不再是本轮留下的样子的文件被视为之后被编辑过，因此除非设置 `options.force` 否则保留而不覆盖。被本轮改名的文件带着轮次开始时的内容回到旧路径，并删除本轮留下的路径；旧路径此刻已持有其他轮次的内容时，保留而不覆盖。它把每个所选文件报告为 `restored`、`kept` 或 `unsupported`，最后一种用于被拒绝的二进制一侧、超过 `maxFileBytes` 的一侧，或读不到的内容；本轮留下为二进制或超限的文件没有可写回的基线。`ctx.workspaceChanges.pending(sessionId)` 把自上次 `acknowledge(sessionId)` 以来记录的每一轮合并成一份清单，每个路径一条并带上本窗口对它做的文件级改动——`added`、`deleted`、`moved` 或 `modified`，窗口内创建又删除的路径不列出，改名则延续其旧路径的血统、因此一串改名仍是一条记录——取值区间从其最早未确认的轮次开始内容到最新记录内容，因此可以在对话末尾一次性审核累积的改动，而不必逐轮回看；`pendingDiff(sessionId, index, signal)` 对比其中某个文件；`acceptPending(sessionId, paths)` 把指定文件移出清单而不改动文件，`restorePending(sessionId, indexes, options, signal)` 写回它们的轮次开始内容，改名路径写回窗口最早的旧路径，`acknowledge` 清空清单，使下一轮记录重新开始。每次成功的撤回都会在内存中留下它覆盖掉的内容以供一次撤销：`ctx.workspaceChanges.undoRestore(sessionId, signal)` 把这些路径放回——撤回时创建的路径再次删除，改写过的路径取回先前内容，改名则两端一起还原——撤回之后又被编辑过的文件保留而不覆盖，并同样报告 `restored`、`kept` 与 `unsupported` 结果。只要存在这样一批可撤销内容，待审载荷就携带 `undo: { available: true, files }`——即使撤回全部待审文件已把清单清空；调用一次撤销即消耗该批次，因此第二次调用返回 undefined。Web 客户端以 `POST /api/changes.pending.undo` 提供它，没有可撤销内容后返回 404。确认（`acknowledge`）会追加一个 `reviewed` 分界事件，因此重启也保留哪些轮次已经审阅过。Host 重启后仍可查看日志中的卡片和已保存的对比。写回文件需要原始快照。

设置 `historyRoot` 后，Host 会在发布摘要前按文件保存压缩的文本对比，事件只增加引用或未保存原因。`ctx.workspaceChanges.history(sessionId, event, index, signal)` 只读本机保存的对比。旧事件可读取与该事件匹配且标明来自 Git 的还原记录。单个对比压缩前后均以 64 MiB 为限。保存失败不影响其他文件。

intent 监听器在策略准入后、提供方修改前捕获 `apply_patch` 的每个新增、更新、删除和移动目标；移动捕获两端。Review 将每个路径与首次基线比较并列出净变化，包括中止补丁已经完成的效果。绑定到非本地工具环境的调用不会被捕获，因为它们修改的是该环境中的文件，而不是 Session 目录。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

每个 Session 一个 `TurnRecorder`，串行化其 git 工作。`turn/start` 每个 Session 只定位一次仓库并创建 Session 的临时对象目录。每个工具调用的 `tool/call` 事件排入改动前的 `add --all --ignore-errors` 快照与 `write-tree`（不可读的文件被跳过并以 git 的退出码 1 报告，快照接受这个退出码）；`tools/pre-execute` 在调用执行前等待该队列，因此没有修改能先于其快照发生。调用的 `tool/result` 排入改动后的快照、两次快照之间的 `diff-tree -r -M --numstat` 与 `--name-status`，以及前后的 HEAD 树读取；只在两次快照之间因 HEAD 移动（机器上运行的 pull、merge 或 checkout）而改动的路径，若窗口前后没有本地改动就排除在外。每轮持有自己的状态对象，因此被中断的轮次仍在运行的记录会在下一轮开始后保留自己那一轮的文件；到记录时还没有结果的工具调用以当时快照收尾。每条命令都带 `GIT_OBJECT_DIRECTORY` 指向临时目录、`GIT_ALTERNATE_OBJECT_DIRECTORIES` 指向仓库的 objects，因此已提交内容从仓库读取，新对象不会落进仓库。文件系统的 `fs/write-intent`、`fs/edit-intent` 与 `fs/delete-intent` waterfall 委托防护决策，然后排入并等待对已解析目标的捕获，确保副本先于修改；文件工具修改后的 `fs/observed` 为已捕获路径记录这次修改留下的内容。`agent/turn-stopping` 在轮内从累计的工具调用窗口记录：按每条路径血统的首次之前与最新之后快照构建合成的之前与之后树，用 `diff-tree -r -M --numstat` 与 `--name-status` 对比，用 `check-ignore` 分类工作树内已捕获路径，未覆盖路径对比其副本，追加事件携带摘要，并把每个所列文件两侧的内容来源——快照树中的路径或一份副本——按事件序号保存在 Host 内存。保存和读取实时对比时使用相同的算法：`ls-tree -l` 定位快照一侧并取其大小，`cat-file blob` 在 `maxFileBytes` 之内读出，副本从磁盘读取，两侧随后走同一个带超时的逐行对比。`turn/end` 仅在最后一次记录尝试之后仍有工具结果结束时再次记录，这覆盖了中止、失败和被转向的轮次，且不会重复一次失败的尝试；早先记录之后的空列表会取代它。仓库的 index 只读取。

git 通过 `subprocess` 能力运行，使用净化后的环境、`GIT_CONFIG_COUNT=0`（凭据清理会移除索引配置的键，因此不继承这些环境配置）、`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`、配置的超时与有界输出。定位失败时会带着警告放弃该轮记录；单个工具调用窗口失败会警告并跳过该窗口的改动，下一轮重新开始。Session 释放与插件释放会中止排队的工作、忘记摘要并删除临时目录。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Web 产出物](../../client/ui-deliverables/README.zh.md)——读取所提供摘要并打开其文件的改动文件卡片。
- [子进程能力](../../subprocess/README.zh.md)——git 运行所经过的接缝。
- [历史本轮改动文件卡片决策](../../../.agents/notes/archived/feature/2026-09-11-turn-changed-files-card.md)——快照设计、覆盖规则、暂缓的影子仓库与被否决的备选方案。

<a id="model-experience"></a>
## 模型体验

无，因为记录器只追加一条仅写日志、只有客户端读取的 `workspace/changes` 事件，不注册任何面向模型的内容。

#### KV Cache 影响

这里的内容不会进入模型请求，因此不影响提供方缓存复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 会话事件保留摘要，最多记录 768 个唯一的非空新增行，保存行号及路径、位置和文本的 SHA-256 摘要，随会话一起删除。通过摘要可以验证对可预测文本的猜测。轮次目录之外的文件与不完整的对比不记录核对信息。快照树和捕获的副本随本机记录会话的释放而清理。
- Web 将对比保存在 `$DSH_HOME/workspace-changes/<会话 ID 的 SHA-256 摘要>`。其中可能含有已删除的文本、忽略文件、工作区外的内容及上下文。导出或删除会话时，须单独复制或删除该目录。
- 有两个 git 功能在快照期间仍会写入仓库自己的 git 目录：`core.splitIndex` 会写 `sharedindex.*` 文件，git-lfs 会对改动文件运行 clean 过滤器并把对象存到 `.git/lfs` 下。
- 需要 git 2.13 或更高版本以支持 `rev-parse --absolute-git-dir`；不支持的仓库格式或其他 git 失败会带着警告放弃本轮，而不是被当成普通目录。
- Session 的首次快照会把工作树里所有未跟踪且未被忽略的文件写进 Session 的临时目录；没有 `.gitignore` 却带着大体积构建产物的仓库，在 Session 释放前会占用同等的临时空间。
- 其他写入者在本次 Session 的工具调用窗口内对共享检出做的改动会归属该轮；Session 空闲时的改动不会。仅在窗口内由检出更新改动的路径不列入，除非窗口前后存在本地改动。
- 本 Session 的后台作业在启动它的工具调用返回之后、且本轮不再有后续工具调用运行期间做出的改动，不归属本轮。
- 不在任何 git 仓库内的工作目录只列文件工具的编辑，卡片里因此没有 shell 改动；Harness home 下的影子仓库暂缓，直到其排除规则能可靠地代替缺失的 `.gitignore`。
- 快照覆盖范围之外只捕获文件工具点名的路径：那里只被 shell 命令改动的文件不会出现，在首次文件工具调用之前被两者都改过的文件从该调用起开始对比。
- 每次文件工具编辑都会把整个文件复制一次，每轮每个路径一次，上限 `maxFileBytes`，即使快照也覆盖该路径；副本随 Session 的临时目录一起删除。
- 对比会把所列文件的完整文本送到客户端，包括被忽略的文件、工作目录之上的仓库文件和工作区外的文件；摘要路由只送路径、行数和该轮开始时所在的目录。必须把这类内容留在 Host 上的部署应把本插件组合出去。
- 退化为整文件替换的对比携带两侧的全部行，最多两倍 `maxFileBytes`。
- Windows 路径在 `path` 中保留原生分隔符；`display` 始终用斜杠分隔。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
