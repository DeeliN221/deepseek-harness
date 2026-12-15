# Agent Note: Directory-platform shell selection for user terminals

Status: implemented

[English](2026-12-13-directory-platform-shell-selection.md) | 中文

## 问题

右侧栏终端此前只启动执行环境的默认 shell。WSL Host 会挂载 Windows 盘，因此 Session 目录可能位于其中——例如 `C:` 上的 Obsidian 笔记库——而这个人日常使用的工具、别名与函数都在 Windows 一侧。在那里启动 WSL shell 运行不了 Windows PowerShell 的 profile，而 Windows shell 根本没有被提供。把目录交给实际启动的那个 shell，也意味着这个选择无法跟着目录走。

[Web 侧栏终端决定](../../archived/feature/2026-09-09-web-sidebar-terminal.md)曾经有开始页 shell 菜单，把一条路径记在 `dsh.terminal.shell` 里；[移除它的修复](../../../../packages/api/terminal-controller/README.zh.md)把新终端固定为 Host 默认值。单一记忆路径无法同时适配 Windows 盘上的笔记库和 `/home` 下的代码仓库，它也不携带 shell 运行在哪个平台这一信息。

## 决定

`TerminalShell` 带有 `platform`，即该 shell 进程自身的平台。于是 Linux 执行环境既能列出自己的 shell，也能列出通过 WSL interop 到达的 Windows shell；必须保持本平台的下游——受沙箱限制的 Agent 终端——据此筛选。

探测会检查每个可校验的已挂载 Windows 盘，并像以前一样按可执行文件名去重：任一盘上的 Windows PowerShell，然后 PowerShell 7 及更高版本的目录，最后 `cmd.exe`。盘来自执行环境自己的 `/proc/self/mounts`，因此自定义挂载根、数据盘或第二套 Windows 安装都无需配置。每次选择 shell 时读一次这张表，因此 Host 运行期间新挂载的盘无需重启即可出现。interop shell 与配置项或执行环境默认值、`shellCandidates` 合并为一张列表，默认项在最前。

默认项跟随 Session 目录。显式的 `shell` profile 启动所有用户终端，与目录无关；否则位于任一已挂载 Windows 盘上的目录启动这些盘上可用的第一个 Windows shell——任一块盘上的 PowerShell 都优先于 `cmd.exe`——其余目录启动执行环境的默认 shell。请求若指定了已探测到的 `shellPath`，仍然优先于两者。

启动参数仍由 shell 自己掌握：POSIX shell 以交互模式启动，PowerShell 只抑制 logo，`cmd.exe` 不需要参数。因此 Windows shell 加载的 profile 与桌面终端加载的一致。

开始页卡片保留一键启动默认 shell，并在其右侧新增箭头打开的 shell 菜单，按平台分组列出已探测的 shell 并标出默认项。所选路径随标签页的导航参数传递，并以 `create.shellPath` 到达创建请求；不做任何持久化，因此选择不会超出它打开的那个终端，也不会再有 `dsh.terminal.shell` 偏好。

Session 目录原样传给 shell。PTY 在 Linux 执行环境中分配，因此 Windows 路径不能作为子进程目录；改由 WSL interop 转换，Windows shell 在盘内路径上以 `C:\…` 启动，在仅存于 WSL 的路径上以 `\\wsl.localhost\` 共享路径启动。

## 考虑过的替代方案

**沿用被移除的设计，全局记住一个所选 shell。** 单一偏好无法同时服务 Windows 盘上的笔记库和 `/home` 下的仓库；目录比任何存储路径判断得更准，而按终端传递的参数让选择留在做出选择的地方。

**只从配置探测 Windows shell。** 每个部署都要硬编码自己的 `/mnt/c/Windows/...` 路径，换一块系统盘或自定义挂载根就失效，路径错误时还会静默地不提供 Windows shell。挂载表是执行环境自己的答案。

**向 PowerShell 询问它自己在哪里。** 定位可执行文件正是要解决的问题，答案不可能来自运行该可执行文件。

**启动前把 Session 目录转换成 Windows 路径。** 子进程目录属于 Linux 侧的 PTY 分配，`C:\…` 在那里不是目录。interop 已经为 Windows 进程生成 Windows 形式，Linux 侧保留它校验过的目录。

**只启动默认 Windows shell，不提供菜单。** 那样就无法在已挂载的多个 Windows shell 之间选择，卡片也无法显示将要启动哪一个。

## 后果

Windows shell 继承启动 WSL 会话的进程的提权状态；DSH 既不提权也不降权，需要普通用户令牌的工具因此可能与桌面终端表现不同。

Windows shell 不报告 shell 活动，自动回收无法观察它；它会保留到关闭或 owner 释放。在仅存于 WSL 的目录上启动的终端还会把 `\\wsl.localhost\` 共享路径当作目录，而 `cmd.exe` 不接受它。

## 验证

单元测试覆盖盘解析、Windows shell 校验、按目录的默认与排序、开始页卡片的说明文字与菜单，以及所选路径到达创建请求。浏览器端到端套件在 replay 模式下固定开始页卡片与默认 shell 的启动。针对这台 WSL 机器的真实环境探测把 `/mnt/c` 解析为 `C` 盘，在 zsh、bash 之外探测到 Windows PowerShell 与 `cmd.exe`，为盘内目录选择 PowerShell、其余目录选择 zsh，并在 PTY 中启动了 PowerShell。
