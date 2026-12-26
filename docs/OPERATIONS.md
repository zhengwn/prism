# 本机文档库的升级、备份与恢复

适用于服务版 0.1.0。所有示例使用测试目录。请先运行 `pnpm build`。源码部署的命令从仓库根目录执行，`PRISM_SERVER_DATA_DIR` 必须和服务指向同一目录。未指定时使用 `data/server`。不要指向桌面版、个人资料目录或网络盘。

## 首次启动与旧版本

- 第一次使用时直接启动，空目录自动创建账号和文档所需的表，无需手动升级。按照[首次登录](../README.md#首次登录与恢复访问)创建唯一的所有者。
- 若用的是 0.1.0 早期工程的服务库，程序会在启动时提示 `db:upgrade` 并停止，不自动改变表结构。先停旧进程，保留旧程序与原数据。需要升级时，用新版执行下表的升级命令。请确认有足够空间容纳原库、备份和数据库临时文件。
- 升级命令先校验库标识与迁移历史，持有写锁时生成已验证快照，随后在事务内加表。快照生成或校验失败会停止，事务失败会回滚。成功后保留原账号、密码与 ID。旧程序不能打开升级后的库。如需回退，把升级前的快照恢复到新目录并用相应的旧版程序启动。回退副本不含升级后的改动。
- 桌面版 Python、Tauri 及 `data.db` 不属于这一路径。仅可参考[归档说明](DESKTOP-ARCHIVE.md)单独恢复旧程序。

## 终端命令

| 用途 | 源码部署 | Docker Compose |
| --- | --- | --- |
| 升级旧服务库 | `pnpm db:upgrade` | 停服务并构建新镜像后运行 `docker compose run --rm --no-deps prism node apps/server/dist/maintenance.js upgrade` |
| 备份 | `pnpm db:backup ./backups` | `docker compose exec prism node apps/server/dist/maintenance.js backup` |
| 恢复到新目录 | `pnpm db:restore <快照目录> ./data/recovered` | `docker compose exec prism node apps/server/dist/maintenance.js restore <快照目录> /data/recovered` |

- 备份支持运行中的 SQLite。命令打印独立快照目录。未指定备份根路径时保存在服务数据目录内的 `backups/`。Compose 容器的路径均在容器内，默认数据卷位于 `/data`。
- 务必一起保留 `snapshot.sqlite` 与 `sha256`。快照含用户文档、修订及认证数据，只应交给可信的部署者，防止日志、Git 和静态文件服务泄漏。校验和用于检测损坏，无法证明文件来源。请另存一份到受保护的独立介质。与原库同盘的备份无法抵御磁盘故障。
- 恢复命令要求目标目录尚不存在、上级目录已存在。校验文件摘要、SQLite 完整性、外键和修订连续性，通过后清除旧会话与一次性码，再生成独立的 `prism.db`。失败时不会覆盖任何已有实例，目标可能留有待查的临时文件。不要将失败目录作为新实例启动。
- 先隔离试读再切换。源码部署示例为 `PRISM_SERVER_DATA_DIR=./data/recovered PRISM_SERVER_PORT=8788 pnpm start`。重新登录并核对文档、层级、原文和修订号。容器部署可将副本复制到新的独立卷后试读。恢复操作不会自动替换运行中的库。
- `docker compose down` 保留命名卷。不要对有用的卷执行带 `--volumes` 的清理命令。定时备份、加密托管、附件与对象存储恢复均未交付。
