---
kind: upgrade-guide
description: GitHub Release 安装使用包内产品依赖图与安装器，替代通过 npm 解析一组包归档的方式。
---

# 离线安装完整 Release 产物

[English](guide.md) | 中文

## 变更

产品产物包含冻结的依赖图、所有选中载荷和可独立执行的 JavaScript 安装器。清单使用第 2 版 schema。包身份包含 peer 上下文，因此同名包可以同时存在多个版本或上下文。Release 清单按图中身份与摘要记录每个载荷；`publish-order.txt` 仍用于 family 发布顺序，不再作为产品安装器。

安装器核验包内字节，只在新的安装根目录内建立包链接。它不访问 registry、不使用已有 npm 缓存、不执行包生命周期脚本，也不替换生产配置。只有真实启动证据匹配精确产品图后，清单才将 `selfContained` 设为 `true`。每个目标分别记录材料校验和启动验证；启动记录为 null 表示尚未实际运行该目标。

## 迁移

1. 下载完整 Release 归档及其校验和、清单资产。保留载荷目录、产品图和 JavaScript 安装器；只复制顶层包归档并不完整。
2. 核对发布的校验和，然后执行 `node offline-install.mjs <产物目录> <全新空安装根目录> <声明的目标ID>`。从图中读取目标 ID，不得替换成其它架构或 libc。
3. 切换服务前，使用独立的空 harness home 运行安装后的 `dsh web`。核对可执行文件的实际路径与版本、本地未认证 HTTP 401，以及 required 插件已完成激活。只有版本字符串不足以证明启动正常。
4. Release owner 批准切换前，保留原 runtime 和生产数据。安装器不修改服务定义或启动器。
