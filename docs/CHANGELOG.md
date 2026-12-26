# Changelog · 服务版

## 0.1.0 开发中

- 默认开发和 Docker 运行时升级至 Node 26 LTS。CI 同时检查 Node 26 和 24，共用原有数据库格式。
- 工作区采用 pnpm 12、Vite 8、Tailwind CSS 4 和 ESLint 10。样式由官方 Vite 插件构建，主题颜色集中在 globals.css。文档树重试和会话刷新保留当前草稿。
- 支持通过部署终端的一次性码初始化所有者和重置密码。增加 Web 登录、注销、会话过期、同源检查和请求限速。
- 登录后进入个人文档库。支持多级文档、Markdown 源码和预览、手动保存、页内草稿与并发冲突对照。
- 每次写入以请求标识和基准修订校验，文档和修订在同一事务提交。新增隔离备份与恢复命令。
- 新库使用 Schema 3，早期服务库通过显式命令先备份后升级。旧程序无法打开升级后的数据库。
- 测试及配置归入 tests，安全与贡献指南、运行时许可、英文说明与更新日志归入 docs，品牌说明归入 assets。
- 共享的 TypeScript 配置和 ESLint 规则集中到 config，Docker 构建规则集中到 deploy。根目录保留 `.nvmrc` 指定 Node 版本。
- 建立 TypeScript 工作区、React 只读导览和 Fastify 同源服务。
- 增加独立 SQLite 启动检查与隔离的 MCP 资源探针。
- 增加自动检查、浏览器测试、容器配置和[交付计划](PLAN-0.1.0.md)。

桌面版的变更记录保留在[旧版快照](DESKTOP-ARCHIVE.md)中。
