# Prism

[English](docs/README.en.md) · [开发计划](docs/PLAN-0.1.0.md) · [文档目录](docs/README.md) · [更新日志](docs/CHANGELOG.md) · [桌面版归档](docs/DESKTOP-ARCHIVE.md) · [GPL-3.0-or-later](LICENSE)

**自托管服务版 0.1.0 · 工程预览，未发布。** Prism 的目标是让人和不同厂商的 Agent 共同维护一部可追溯的个人百科。用户通过浏览器阅读和编辑，Agent 通过远程 MCP 按授权查找资料、提交成果。

登录后可以创建多级文档、编写和预览 Markdown、处理保存冲突，并通过终端备份和恢复文档库。正式远程 MCP 与桌面版数据导入仍未开放。**仅限本机开发，不要将当前实例暴露到公网。** 桌面版 1.0.0 开发快照保持原样。

## Quick Start

默认使用 Node.js 26 LTS 和 pnpm 12.31.0。使用 nvm 时，首次在仓库根目录运行 `nvm install`，以后运行 `nvm use`。本项目也测试 Node 24.14.0 及以上的 24.x 版本。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

打开 [Prism](http://127.0.0.1:8787) 或查看[健康状态](http://127.0.0.1:8787/health)。停止使用 Ctrl+C。默认服务库为 `data/server/prism.db`。全新安装直接启动。若提示需要升级早期服务库，请参阅[升级与恢复](docs/OPERATIONS.md)。Node 24 可能提示内置 SQLite 仍属实验功能。

- `PRISM_SERVER_DATA_DIR` 可指定独立的持久化目录，使用服务器本机磁盘。不要指向桌面版的 `~/.prism` 或已有私人资料。
- `PRISM_SERVER_PORT` 默认 8787。开发时运行 `pnpm dev`，在 [Vite](http://127.0.0.1:5173) 查看 Web。后端和类型构建一并启动。请勿同时运行同一实例的开发和生产命令。
- 使用 [Docker Compose](compose.yaml) 的开发者可以在根目录运行 `docker compose up --build --wait`。只向宿主机回环地址发布 8787，使用独立的命名卷。停止时用 `docker compose down` 保留卷。Docker 验证状态见[计划](docs/PLAN-0.1.0.md)。

## 本机开发测试

想直接体验登录和文档操作时，在根目录运行 `pnpm dev:admin`，打开 [本机测试版](http://127.0.0.1:8788)。用户名和密码均为 `admin`，无需生成一次性码。首次运行前按上方步骤安装依赖。

测试版使用独立的内存数据库和会话，刷新页面或退出登录不会清空文档。**停止服务后所有测试内容都会清空**。请只使用虚构资料，不要共享或转发端口。普通 `pnpm start`、`pnpm dev` 和 Docker 部署没有这个预设账号，已有账号与密码规则保持不变。

## 首次登录与恢复访问

启动服务后，在另一终端的项目根目录运行对应命令。源码部署须使用与服务相同的 `PRISM_SERVER_DATA_DIR`。容器部署请在运行中的容器内生成码。

| 操作 | 源码部署 | Docker Compose |
| --- | --- | --- |
| 首次设置 | `pnpm owner:init` | `docker compose exec prism node apps/server/dist/owner.js setup` |
| 忘记密码 | `pnpm owner:recover` | `docker compose exec prism node apps/server/dist/owner.js recover` |

1. 把终端的一次性码粘贴到本机 Web 页面。码在 10 分钟内有效，重新生成会使旧码失效。请勿将码写入 URL、日志或聊天。
2. 设置用户名和 15 至 128 个字符的密码。实例只允许一名所有者，没有默认密码或公开注册。登录后进入“我的知识库”，在侧栏可阅读导览或退出。
3. 忘记密码时，在登录页点“忘记密码？”并使用恢复码设置新密码。用户名和用户 ID 保留，其他会话立即失效。恢复账户访问不恢复数据库文件。

## 第一次写文档

点击“新建文档”，写一篇“项目”概览并保存。在正文页点“新建子文档”创建 Atlas。点侧栏标题阅读，点箭头只折叠或展开目录。每个条目都能写正文。

- 编辑时用 Markdown 源码，切换到预览检查表格、代码块和列表。点“保存”或按 Ctrl/Cmd + S。预览不执行 HTML，不自动下载外部图片。
- 切换文档后可从侧栏找回本标签页的草稿。遇到版本冲突时，核对两版并编辑草稿，再选择“基于最新版继续编辑”并保存。保存结果不明确时原样重试，服务会识别同一请求。
- 草稿只保存在页面内存。请在刷新、关闭、退出或会话过期前保存。所见即所得编辑、全文检索和历史回滚界面尚未开放。
- 使用 `pnpm db:backup` 创建一致快照。[维护手册](docs/OPERATIONS.md)说明如何验证、恢复到独立目录和升级早期服务库。

## 项目结构

| 目录 | 当前职责 |
| --- | --- |
| [apps/web](apps/web/) | React + Vite，账户、文档树、编辑器、导览、语言与主题 |
| [apps/server](apps/server/) | Fastify 入口、同源 API、Cookie、终端命令和 Web 静态资源 |
| [packages/core](packages/core/) · [contracts](packages/contracts/) | 认证、文档写入规则、版本冲突和共享类型 |
| [packages/database](packages/database/) | SQLite、文档与修订、事务、备份恢复和升级 |
| [packages/mcp](packages/mcp/) | 官方 TypeScript SDK 的隔离协议探针，默认未挂载 |
| [config](config/) | TypeScript 共享配置与 ESLint 规则 |
| [tests/integration](tests/integration/) · [tests/e2e](tests/e2e/) | 存储和 HTTP 测试、Chromium 端到端测试 |
| [deploy](deploy/) · [scripts](scripts/) | 容器镜像、文档与第三方许可检查 |
| [docs](docs/) · [assets](assets/) | 产品与运维文档、许可清单、品牌资料 |

## 开发与验证

```sh
pnpm check
pnpm exec playwright install chromium
pnpm test:e2e
pnpm licenses:check
```

`pnpm check` 覆盖本地文档、版本、翻译键、ESLint、TypeScript、Vitest 和生产构建。浏览器测试会在临时目录启动独立服务，使用随机端口。参见[贡献指南](docs/CONTRIBUTING.md)、[安全说明](docs/SECURITY.md)和[开发指南](AGENTS.md)。

## 本地验证结果

使用隔离数据库验证了迁移、失败回滚、所有者认证和会话撤销。Chromium 验证了设置、登录、恢复、语言、主题和断连重试。Docker Compose 已在 Linux ARM64 上验证重启和复用持久卷，详见[复验记录](docs/PLAN-0.1.0.md)。尚未完成远程 CI 和真实云端 Agent 验收。

## License

[GPL-3.0-or-later](LICENSE) · [第三方声明](docs/licenses/THIRD_PARTY_NOTICES.md) · [依赖许可原文](docs/licenses/THIRD_PARTY_LICENSES.txt)
