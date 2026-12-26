# 0.1.0 工程预览的实际边界

这份文档只描述服务版已经接通的路径。生产目标见[服务版设计](design/server-architecture.md)，当前交付范围见[开发计划](PLAN-0.1.0.md)。

```text
浏览器 → Vite 开发代理或 Fastify 静态资源
       → /api/v1/documents → Documents → SQLite 文档与修订
       → /api/v1/auth/* → OwnerAuth → SQLite 所有者与会话
部署终端 → owner.js ────────────┘
       → GET /health → PrismService → SQLite 迁移版本检查
隔离测试 → MCP 资源探针 ────┘
```

- apps/web 使用 React、TypeScript、Vite 8、Tailwind CSS 4 和 i18next。通过 `@tailwindcss/vite` 构建样式，扫描范围和主题变量在 [globals.css](../apps/web/src/styles/globals.css) 中配置。导览随 Web 构建，不向用户数据库写入样例。页面可见时每 30 秒检查服务，恢复可见和手动重试时也会检查。只在异常时显示提示和重试入口。
- apps/server 用 Fastify 启动。普通进程绑定 127.0.0.1，开发容器在自身网络中监听，Compose 只向宿主机回环地址发布。Web 仅从 apps/web/dist 提供主页、图标和构建后的 JS/CSS。不得把数据卷作为静态根目录。
- `GET /health` 成功返回 200，存储未就绪时返回 503。响应含 service、version 和 status，无数据路径、账户或凭据。数据库无法安全初始化时进程启动失败，不开放端口。
- 默认运行时和容器使用 Node 26 LTS。packages/database 使用内置的 `node:sqlite`，优先使用 Node 26.11 起提供的 `Database`，兼容 Node 24 的 `DatabaseSync`。数据库名为 prism.db，系统标记为 PRSM。Schema 1 创建迁移记录，Schema 2 增加 users、owner_code 与 web_sessions。Schema 3 增加知识库、文档与修订。新实例从空库初始化。遇到早期服务库，启动会提示显式升级。升级命令先生成已验证副本再在事务内升级。启用 WAL 和外键。拒绝桌面版 data.db 所在目录、符号链接目标、已有的其他格式或高版本库。不会读取桌面凭据或走旧库升级流程。
- packages/mcp 使用官方 TypeScript SDK 和 Node 适配器。测试进程显式挂载资源探针，验证初始化和读取服务状态。普通启动没有 /mcp 路由、授权或文档工具，也没有供用户启用探针的配置。
- 测试用临时目录，模拟失败时不记录原始异常或路径。关闭 Fastify 时释放数据库。提供终端备份和独立恢复。定时备份、自动导出、向量化和远程接入仍未启用。

## 本机所有者与会话

部署者通过[终端命令](../README.md#首次登录与恢复访问)签发一次性码。初始化和恢复各有指定用途，仅最新一枚可用，10 分钟过期。常规服务没有发码接口、预设账户或公开注册。所有者 ID 在服务端生成，部分唯一索引限制一个所有者，改密保留 ID。

仅[本机测试入口](../scripts/dev-admin.mjs)在新的 SQLite 内存库中创建固定测试账号。它绑定 127.0.0.1，端口默认为 8788，可用 `PRISM_DEV_PORT` 调整。忽略常规服务的数据路径和端口，拒绝生产及 Prism 容器环境，启动脚本不随镜像分发。登录仍通过原有校验和限速。测试实例使用 `prism_test_session`，常规服务使用 `prism_session`。服务端在测试会话响应中标明 `temporary`，供界面提示数据生命周期。

| 同源接口 | 行为 |
| --- | --- |
| `GET /api/v1/auth/session` | 未设置时返回 setup，未登录时返回 anonymous。仅有效会话返回用户名和剩余毫秒数 |
| `POST /api/v1/auth/setup` | 一次性码、用户名和密码换取首个会话 |
| `POST /api/v1/auth/login` | 校验用户名密码，轮换当前浏览器的会话 |
| `POST /api/v1/auth/recover` | 恢复码和新密码换取新会话，撤销该用户所有旧会话 |
| `POST /api/v1/auth/logout` | 删除当前会话并清除 Cookie |

- 初始化、登录和恢复按接口和直连 IP 各限每分钟 5 次，超限返回 429。计数保存在单进程内，进程重启会清零。会话查询和退出独立可用。API 只接受本机 Host，写请求还要求同源 Origin 和 `X-Prism-Request: web`，不开放跨域。Vite 代理保留 Host。其余已注册的 API 路由默认校验会话，通过后由服务端设置 ownerId。
- 密码使用 [Node scrypt](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback) 异步处理，独立 16 字节随机盐，scrypt-v1 参数为 N=32768、r=8、p=3，见 [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)。异步计算后在写事务内重验凭据或码，保证改密、消费码、撤销和创建会话一起提交或回滚。
- 一次性码与会话分别使用 32 字节随机值，库内只存 SHA-256 摘要。会话绝对有效期 12 小时，服务端逐次检查。Cookie 使用 HttpOnly、SameSite=Strict 和 Path=/api。本机 HTTP 不带 Secure。Web 重新获得焦点或到期时复核登录状态，API 响应禁止缓存。隔离恢复时撤销旧会话和一次性码。公网 HTTPS 与代理信任仍待验证。

## 所有者的文档库

首版每位用户拥有一个 library。创建账号或升级旧库时分配。会话里的用户 ID 决定查询范围，客户端不能指定作者、库 ID 或权限。顶层文档默认私有，子文档记录继承关系。当前只有所有者能使用这些接口，连接授权和移动文档不在本版范围内。

| 路径 | 参数与结果 |
| --- | --- |
| `GET /api/v1/documents` | 省略 parentId 列顶层，指定后列直接子页。按创建顺序返回摘要与 hasChildren，limit 为 1–100，默认 50。next 非空时用作下一次的 after，游标必须属于同一父页和库 |
| `GET /api/v1/documents/:id` | 取得当前修订的标题、Markdown、稳定 ID、父 ID、作者、版号和毫秒时间戳 |
| `POST /api/v1/documents` | 提交 requestId、baseVersion=0、title 和可选的 parentId、markdown，成功返回 201 |
| `PATCH /api/v1/documents/:id` | 提交 requestId、当前 baseVersion、title 或 markdown，成功返回新修订。父级不可改 |

- 首版标题去掉两端空白，最多 200 个 UTF-16 码元。正文最多 512 KiB，按 UTF-8 计算，直接保存源码。渲染过程不回写正文。Markdown 预览使用 react-markdown 和 remark-gfm，禁用原始 HTML 和图片自动请求，外部网页链接须主动点击。
- 创建和修订用 SQLite 写事务串行校验。documents 保存稳定身份、单父级和当前版指针。revisions 按版本保存完整快照、作者、请求标识和内容指纹。复合外键限制同库父级和匹配的当前修订，创建时父页必须已存在，首版禁止改父级，杜绝循环。
- 同库相同请求标识与相同参数重试返回原来提交的版本。改用其他参数返回 409 request_reused。过期基准返回 409 conflict 和本用户可读的最新版。无访问权的文档、父级和游标统一返回 404，不包含标题和路径。缺少会话的读取返回 401。写入失败回滚并隐藏内部错误。
- Web 采用 Markdown 源码编辑和独立预览。草稿保留在当前标签页内存，切换页面、保存失败和版本冲突均可继续编辑。刷新或关闭页面时提示未保存修改，确认退出或会话到期清除工作区。不得将草稿当作持久化备份。
- [升级、备份与恢复](OPERATIONS.md)使用 SQLite 一致快照，包含已提交的 WAL 记录。恢复到新目录前核验摘要和数据库，撤销原访问凭据后才提供服务库。与原库互不覆盖。
