# 实例启动层（canonical）

DSH 实例 `zzl` / `dmh` 的启动包装层（systemd ExecStart → start-native.sh → run.py → `dsh web`）。
2026-12-03 由 `~/dsh/{zzl,dmh}/svc/` 迁入本仓库并改为唯一真源，现场目录是软链：

- `~/dsh/zzl/svc` → `ops/instance-launchers/zzl`（dsh-zzl.service）
- `~/dsh/dmh/svc` → `ops/instance-launchers/dmh`（dsh-dmh.service）

约定：
- 改启动层代码只改这里，两实例差异靠 systemd 环境变量（DSH_HOME / DSH_WORKSPACE / 端口）而不是复制文件。
- 本目录只放源码与配置；`__pycache__`、`*.log`、`*.bak-*` 不入库（见 .gitignore）。
- 两实例均通过 `DSH_PUBLIC_URL` 指定浏览器入口，并通过逗号分隔的 `DSH_EXTRA_TRUSTED_HOSTS` 保留明确配置的其他访问地址。
- 两实例目录暂保留各自副本，后续再做去重；去重前先在单实例验证。
