# 0.1.0 工程预览的实际边界

这份文档只描述服务版已经接通的路径。生产目标见[服务版设计](design/server-architecture.md)，当前交付范围见[开发计划](PLAN-0.1.0.md)。

```text
浏览器 → Vite 开发代理或 Fastify 静态资源
       → GET /health → PrismService → SQLite 迁移版本检查
隔离测试 → MCP 资源探针 ────┘
```

- apps/web 使用 React、TypeScript、Vite、Tailwind 和 i18next。导览是随 Web 构建的内容，不向用户数据库写入样例。健康状态从同源请求取得，可手动重试。
- apps/server 用 Fastify 启动。普通进程绑定 127.0.0.1，开发容器在自身网络中监听，Compose 只向宿主机回环地址发布。Web 仅从 apps/web/dist 提供主页、图标和构建后的 JS/CSS。不得把数据卷作为静态根目录。
- `GET /health` 成功返回 200，存储未就绪时返回 503。响应含 service、version 和 status，无数据路径、账户或凭据。数据库无法安全初始化时进程启动失败，不开放端口。
- packages/database 使用 Node 24 内置的实验性 node:sqlite。数据库名为 prism.db，系统标记为 PRSM，Schema 1 只创建迁移记录。启用 WAL 和外键。拒绝桌面版 data.db 所在目录、符号链接目标、已有的其他格式或高版本库。不会读取桌面凭据或走旧库升级流程。
- packages/mcp 使用官方 TypeScript SDK 和 Node 适配器。测试进程显式挂载资源探针，验证初始化和读取服务状态。普通启动没有 /mcp 路由、授权或文档工具，也没有供用户启用探针的配置。
- 测试用临时目录，模拟失败时不记录原始异常或路径。关闭 Fastify 时释放数据库。尚无自动备份、导出、向量化、远程登录或个人内容写入。
