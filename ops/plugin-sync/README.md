# ops/plugin-sync — 把插件改动同步到加载它的每个 DSH 实例

一条命令完成「推送 → 各实例更新 → 生效」：

```sh
node ops/plugin-sync/sync.mjs            # 全部自维护插件
node ops/plugin-sync/sync.mjs --only dsh-favorites
node ops/plugin-sync/sync.mjs --dry-run  # 只看会做什么
node ops/plugin-sync/sync.mjs --json     # 机器可读结果
```

装一次提交后自动跑（后台，不阻塞 commit）：

```sh
bash ops/plugin-sync/install-hooks.sh
```

## 判定与动作

1. **推送**：每个 `../plugins/*` 里带 `origin` 的仓库执行 `git push`（已同步时是 no-op）。
2. **判定该实例是否加载**：读该实例 `profiles/web/package.json`，按插件目录名、包名或 `link:` 目标路径匹配 `dependencies` 与 `dsh.profile.bundles`。不加载的实例直接跳过，绝不擅自安装。
3. **更新**：
   - 本地实例（zzl / dmh）与本机共享同一份源码，只记录源码树哈希；
   - 远端且设备有 GitHub 凭据（mac）：`git fetch && git merge --ff-only` 该仓库；
   - 远端且没有凭据（work）：把本机源码树打成 tarball 传过去解包，并记录内容哈希；
   - 远端目标不是 git checkout（例如 `.dsh/plugins/` 下的发布包副本）：**跳过并报告**，不覆盖不是本工具装的安装。
4. **生效**：内容有变化才重启该实例；正在运行本脚本的实例（zzl）默认不重启，否则会打断提交它的那一轮对话。需要立刻生效时：

```sh
systemd-run --user --collect --on-active=30 --unit=plugin-sync-restart systemctl --user restart dsh-zzl.service
```

## 实例表

| 实例 | 如何到达 | 生效方式 |
|---|---|---|
| zzl | 本机 | `systemctl --user restart dsh-zzl.service`（默认跳过自身） |
| dmh | 本机 | `systemctl --user restart dsh-dmh.service` |
| mac | `ssh mac` | `launchctl kickstart -k gui/501/site.xbugs.dsh` |
| work | `ssh work` + `wsl.exe` | `systemctl --user restart dsh.service`（在 WSL 内） |

新增实例改脚本顶部的 `INSTANCES`；设备需要免密 ssh（`BatchMode`）。

## 已知边界

- 热更新在本机没有生效：改了 `link:` 指向的插件源码后，即便配置文件被触碰触发 recomposition，运行中的实例也没有重载该插件，因此本地实例仍以重启为准（HMR 的 `root` 监视已在 zzl/dmh profile 里配置，待查）。
- 远端 `.dsh/plugins/` 下的发布包副本（如 mac 的 obsidian、task-center）不在同步范围；要更新它们按各自的发布流程重新安装。
