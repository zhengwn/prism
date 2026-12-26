# Prism

[English](README.en.md) · [开发计划](docs/PLAN-0.1.0.md) · [文档目录](docs/README.md) · [桌面版归档](docs/DESKTOP-ARCHIVE.md) · [GPL-3.0-or-later](LICENSE)

**自托管服务版 0.1.0 · 工程预览，未发布。** Prism 的目标是让人和不同厂商的 Agent 共同维护一部可追溯的个人百科。用户通过浏览器阅读和编辑，Agent 通过远程 MCP 按授权查找资料、提交成果。

本分支已接通 Fastify、React、独立 SQLite 与健康检查，提供只读的内置导览。尚未实现所有者登录、个人文档读写、正式远程 MCP 和旧库导入。**仅限本机开发，不要将当前实例暴露到公网。** 桌面版 1.0.0 开发快照保持原样。

## Quick Start

使用 Node.js 24（至少 24.14.0）和 pnpm 11.21.0。使用 nvm 时可先运行 `nvm use`。从仓库根目录运行。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

打开 [Prism](http://127.0.0.1:8787) 或查看[健康状态](http://127.0.0.1:8787/health)。停止使用 Ctrl+C。首次启动在 `data/server/prism.db` 初始化服务库，当前只记录迁移版本。Node 24 可能提示内置 SQLite 仍属实验功能。

- `PRISM_SERVER_DATA_DIR` 可指定独立的持久化目录，使用服务器本机磁盘。不要指向桌面版的 `~/.prism` 或已有私人资料。
- `PRISM_SERVER_PORT` 默认 8787。开发时运行 `pnpm dev`，在 [Vite](http://127.0.0.1:5173) 查看 Web。后端和类型构建一并启动。请勿同时运行同一实例的开发和生产命令。
- 使用 [Docker Compose](compose.yaml) 的开发者可以在根目录运行 `docker compose up --build --wait`。只向宿主机回环地址发布 8787，使用独立的命名卷。停止时用 `docker compose down` 保留卷。Docker 验证状态见[计划](docs/PLAN-0.1.0.md)。

## 项目结构

| 目录 | 当前职责 |
| --- | --- |
| [apps/web](apps/web/) | React + Vite，内置导览、中英文、主题与健康状态 |
| [apps/server](apps/server/) | Fastify 入口、HTTP 健康检查、Web 静态资源与退出清理 |
| [packages/core](packages/core/) · [contracts](packages/contracts/) | 服务生命周期、共享状态类型与响应校验 |
| [packages/database](packages/database/) | 独立 SQLite 文件、数据库身份检查和初始化事务 |
| [packages/mcp](packages/mcp/) | 官方 TypeScript SDK 的隔离协议探针，默认未挂载 |
| [tests](tests/) · [deploy](deploy/) | 集成测试、Playwright 和容器构建 |

## 开发与验证

```sh
pnpm check
pnpm exec playwright install chromium
pnpm test:e2e
pnpm licenses:check
```

`pnpm check` 覆盖本地文档、版本、翻译键、ESLint、TypeScript、Vitest 和生产构建。浏览器测试会在临时目录启动独立服务，使用随机端口。参见[贡献指南](CONTRIBUTING.md)、[安全说明](SECURITY.md)和[开发指南](AGENTS.md)。

## 本地验证结果

工程初始化使用隔离数据库验证了重复启动、拒绝旧库和未知版本、服务健康、静态文件边界和 MCP 协议握手。Chromium 验证了中英文、主题、导航和断连恢复。尚未在真实云端 Agent、Docker 环境或远程 CI 上跑完验收。

## License

[GPL-3.0-or-later](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · [依赖许可原文](THIRD_PARTY_LICENSES.txt)
