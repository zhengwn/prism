# 桌面版归档与恢复

2026-12-25 将桌面版 1.0.0 开发工作区完整保存到本地 Git 历史。包含未提交的桌面实现、测试、原设计资料和同期服务版草案。此记录不构成正式发布。

| 项目 | 标识 |
| --- | --- |
| 归档分支 | `legacy/desktop` |
| 归档标签 | `desktop-v1.0.0-dev-20261225` |
| 归档提交 | `a62862311ac1285c2f275fde176b945143ad56f9` |
| 两条分支共同基线 | `9293a670ce62da7a233634d32a4593f14eb43463` |
| 首次服务版开发分支 | `feat/server-0.1.0`，从上述 main 基线创建 |

归档纳入原有 359 个跟踪文件（其中 78 个有修改）和 34 个新文件。已从完整 Git bundle 独立克隆并执行 `git fsck`，对照初始工作区核验 393 个文件的 SHA-256，也核对了源码压缩包。独立构建包包含 release 和桌面二进制目录的 187 个文件，按原件逐个校验。历史构建可能早于快照，请按原有清单复验。个人资料库、密钥、依赖安装目录、构建缓存不属于源码归档。

## 从本地标签恢复

在持有归档标签的本地仓库执行，使用空白目标目录，不需要切换当前工作区。

```sh
git worktree add --detach ../prism-desktop-review desktop-v1.0.0-dev-20261225
```

## 从独立归档恢复

同级私有目录 `prism-desktop-archive-20261225` 不属于服务版 Git。分支和标签没有推送到远端。其他克隆须先取得归档。进入私有目录后按其中的 README 核对与恢复。

```sh
shasum -a 256 -c SHA256SUMS
git clone -b legacy/desktop prism-desktop.bundle prism-desktop-review
(cd prism-desktop-review && shasum -a 256 -c ../SOURCE-SHA256.txt)
```

归档副本中保留了旧版的 `README.md`、`AGENTS.md`、`docs/TRIAL.md`、`docs/ACCEPTANCE.md`、`docs/REFERENCE.md`、`docs/MANUAL.md` 和完整历史说明。复验旧程序请用隔离目录。禁止让新服务打开桌面库或将本机 Sidecar 暴露到公网。旧版数据库导入工具尚未实现。
