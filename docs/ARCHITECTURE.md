# Prism 服务版当前架构

本文记录当前源码的行为。`/health` 和 MCP 初始化返回的工程版本为 [`0.9.1`](../apps/server/package.json)，数据库沿用 Schema 16。构建 [5301148](https://github.com/zhengwn/prism/commit/5301148cd745312f39eaa8923b4f9f192159355f)修正了[连续编辑与搜索重试](PLAN-0.9.1.md#连续编辑与搜索重试)。构建 [62fa070](https://github.com/zhengwn/prism/commit/62fa070ef77fc12dc7e4a45fe7dbf09542dd9af9)修正了[相邻格式与引用块编辑](PLAN-0.9.1.md#相邻格式与引用块编辑)。[构建 52e34ad](PLAN-0.9.1.md#长按删除与简写表格)修复了长按删除时误删源码的问题。[本次更新](PLAN-0.9.1.md#表格续写与链接编辑)改进了表格续写、文档链接和中文状态排序，沿用构建 `c257afa` 的[官方 Skill](#prism-规则与发布)和[远程 OAuth 动态注册](#隔离的-oauth-授权流程)。早于 `c257afa` 的同版本安装包只提供简短指引，OAuth 需预登记。服务版已通过 [0.9.0 本机协作验证](PLAN-0.9.0.md)，[1.0.0 稳定交付评估](PLAN-1.0.0.md)仍待真实跨厂商交接验收。

如果你正在配置客户端，从 [MCP 接入指南](MCP-SETUP.md)开始。已经连上的 Agent 可按[使用手册](AGENT-GUIDE.md)工作。目标架构见[服务版设计](design/server-architecture.md)，各里程碑的验收记录见[路线图](ROADMAP.md)。

## 从一次提问看架构

Prism 是一个模块化单体。浏览器和 Agent 都连接到同一个 Fastify 服务，分别使用 Web 会话和 MCP 凭据。两条路径在 Core 汇合，使用同一套授权、检索和修订规则。SQLite 保存 Markdown 正文、修订、资料快照、授权和索引。附件文件默认存放在本机，库中记录它们属于哪些版本。

以[上手教程](USER-GUIDE.md)为例。你把“所有设备都能首次离线启动”改成“仅验证测试机 A”，随后 Agent 被问到“升级安装测过吗？”

```mermaid
sequenceDiagram
    participant W as 所有者的浏览器
    participant P as Prism 服务
    participant D as SQLite
    participant A as AI 客户端
    W->>P: 保存复盘，基于第 2 版
    P->>D: 核对身份和基准，提交第 3 版并更新索引
    P-->>W: 返回第 3 版
    A->>P: prism_search 检索启动故障，指定 context_chars
    P->>D: 在当前连接可见的范围内搜索
    P-->>A: 第 3 版片段、固定链接及可见引文
    opt 引文可见且需核对测试范围
        A->>P: prism_read_source 指定快照 1
        P->>D: 复查资料授权并读取指定快照
        P-->>A: 测试记录原文和快照链接
    end
```

这条路径解释了三个日常操作。

- **为什么新会话能找到更正？** 保存时，文档、修订和检索索引在同一事务中更新。后续搜索按当前授权读取已提交内容。Agent 需要主动调用工具，Prism 不保存聊天来推断上下文。全文检索由本机完成，可选的[本机向量服务](OPERATIONS.md#检索和本机向量化)默认关闭。
- **为什么能读复盘却看不到测试记录？** 子页动态继承父页权限，独立资料只在首次从文档收录时复制授权。后加的连接可能需要单独的资料权限。关联、引文、模板和规则都不会扩大权限。
- **如何核对旧结论？** 固定链接让登录后的所有者回看当时的修订。MCP 读取文档时只提供当前版，指定过期版号会返回冲突，防止把新内容当成旧证据。资料则能按引用的快照号回读原文。提交更改也要核对基准，避免覆盖其他人的更正。

## 服务入口与数据流

```text
浏览器 → Vite 开发代理或 Fastify 静态资源
       → /api/v1/documents → DocumentQueries、DocumentCommands、DocumentTree → SQLite 文档、修订、引用和授权
       → /api/v1/sources、/api/v1/uploads、/api/v1/attachments → Sources、Attachments → SQLite、本机文件及可选 S3
       → /api/v1/search → Search → SQLite FTS5 与显式配置的本机向量服务
       → /api/v1/trash → Trash 与 DocumentTree → SQLite 回收批次
       → /api/v1/skills → Skills → 随服务提供的官方 Skill，SQLite 自定义规则、发布、连接名单与建议
       → /api/v1/templates → Templates → SQLite 模板与按连接授权
       → /api/v1/auth/* → OwnerAuth → SQLite 所有者与会话
       → /api/v1/agents → Agents → SQLite 连接与授权范围
       → /api/v1/oauth/:uid → 所有者确认 → 授权服务器与 Agents
后台导出线程 → Markdown 投影 → 私有目录与 SQLite 导出记录
部署终端 → owner.js → OwnerAuth
服务检查 → GET /health → PrismService → SQLite 迁移版本检查
隔离测试 → MCP 资源探针 → PrismService
Agent → /mcp → API Key 或 OAuth 访问令牌 → Agents → 按当前授权调用知识库服务
```

- apps/web 使用 React、TypeScript、Vite 8、Tailwind CSS 4 和 i18next。通过 `@tailwindcss/vite` 构建样式，扫描范围和主题变量在 [globals.css](../apps/web/src/styles/globals.css) 中配置。登录后直接显示知识库，空库提供新建文档入口。页面可见时每 30 秒检查服务，恢复可见和手动重试时也会检查。只在异常时显示提示和重试入口。
- apps/server 用 Fastify 启动。普通进程绑定 127.0.0.1，开发容器在自身网络中监听，Compose 只向宿主机回环地址发布。Web 仅从 apps/web/dist 提供主页、图标和构建后的 JS/CSS。不得把数据卷作为静态根目录。
- `GET /health` 成功返回 200，存储未就绪时返回 503。响应含 service、version 和 status，无数据路径、账户或凭据。数据库无法安全初始化时进程启动失败，不开放端口。
- 只有本次以独占方式创建的磁盘文件才允许初始化空结构。若已有 `prism.db` 为空，或缺少主库却有备份标记、恢复中间文件、SQLite 伴随文件、附件或备份目录，启动和所有者初始化都会停止。参见[首次启动与旧版本](OPERATIONS.md#首次启动与旧版本)。
- 默认运行时和容器使用 Node 26 LTS。packages/database 使用内置的 `node:sqlite`，优先使用 Node 26.11 起提供的 `Database`，兼容 Node 24 的 `DatabaseSync`。数据库名为 prism.db，系统标记为 PRSM。Schema 1 创建迁移记录，Schema 2 增加 users、owner_code 与 web_sessions。Schema 3 增加知识库、文档与修订。Schema 4 增加 Agent 连接及修订署名。Schema 5 增加 OAuth 客户端标识，旧连接保留原密钥摘要。Schema 6 增加 OAuth 授权与令牌记录。Schema 7 增加文档恢复来源和原因。Schema 8 增加逐页授权、树版本和变更请求记录。Schema 9 为每次修订保存章节、段落和出链。Schema 10 保存模板各版、按版的连接名单和文档修订的属性、标签与模板来源。Schema 11 增加资料快照、独立授权、引文、附件与子树回收批次。Schema 12 增加全文投影、FTS5 与本机向量缓存。Schema 13 增加规则历史、发布授权和 Agent 建议。Schema 14 增加附件后端指纹、导出代际和上一完整文件清单。Schema 15 增加建议连接、待审记录与修订确认。Schema 16 增加附件移除记录，用来区分主动移除和历史绑定缺失。新实例从空库初始化。遇到早期服务库，启动会提示显式升级。升级命令先生成已验证副本再在事务内升级。启用 WAL 和外键。拒绝桌面版 data.db 所在目录、符号链接目标、已有的其他格式或高版本库。不会读取桌面凭据或走旧库升级流程。
- packages/mcp 使用官方 TypeScript SDK 和 Node 适配器。测试进程显式挂载资源探针，验证初始化和读取服务状态。默认关闭文档工具，启用[本机 Agent 接入](#本机-agent-接入)也不会开启健康探针。
- 测试用临时目录，模拟失败时不记录原始异常或路径。关闭 Fastify 时释放数据库。提供终端备份、完整性巡检和独立恢复演练。定时备份与巡检需部署者显式启用。自动导出和本机向量化默认关闭，支持部署者显式配置。公网接入尚未验收。

## Core 服务装配与依赖边界

[Fastify 入口](../apps/server/src/app.ts)为每个应用实例调用一次 [createLibrary](../packages/core/src/library.ts)。HTTP 和 MCP 共享同一组服务、存储连接、上传状态和配置。不同实例独立装配。[Documents](../packages/core/src/documents.ts)保留已有构造参数和方法，转发给同一实现。HTTP 与 MCP 路由只声明各自所需的方法，实际授权仍在 Core 执行。

| 职责 | 实现与约束 |
| --- | --- |
| 存储 | `DocumentStore` 只在服务装配时聚合各类存储。业务模块从[页面存储](../packages/core/src/page-store.ts)和相应领域的接口选取所需方法。数据库实现仍在 database，跨领域写入共享事务 |
| 身份与授权 | [身份解析](../packages/core/src/access.ts)在调用时区分所有者与实时连接。[可见范围](../packages/core/src/visibility.ts)解析继承、例外和内部链接。[文档树](../packages/core/src/tree.ts)处理权限管理和移动预览。首次收录资料只获取当时的有效授权 |
| 文档读取 | [DocumentQueries](../packages/core/src/document-queries.ts)在读快照中取得正文、目录、历史与引用。[页面读取与过滤](../packages/core/src/document-access.ts)按原始序号对应可见引文，从当前绑定重建证据。读取、建议冲突和重试都按当前权限过滤，正文片段、上级和引用标签的显示不改写存储层返回的对象。同一次读取中的资料链接和引文共享该次授权结果 |
| 文档提交 | [DocumentCommands](../packages/core/src/document-commands.ts)处理新建、修订和历史恢复。采纳建议的内部入口仅交给审核服务，在审核事务内写入修订。各条路径按相同顺序保存修订、元数据、索引、附件和引文。核验引文只读获准的指定快照，并比对原文和可见文字 |
| 输入与重试 | [共享校验](../packages/core/src/page-input.ts)区分查询字符串和 JSON 数值。直接调用 Core 时，输入对象只接受白名单内可枚举的自有数据字段，列表逐项检查，拒绝数组空洞。各业务保留可选字段、默认页长和长度单位。[文档输入](../packages/core/src/document-input.ts)保留既有规范化及字段顺序。[请求记录](../packages/core/src/requests.ts)沿用原有命名空间，重放前复查权限 |

Web 的[请求模块](../apps/web/src/lib/request.ts)统一构建业务请求、处理超时、取消与通用错误。已取消的请求不会发送，写入不自动重放。错误类别须与 HTTP 状态匹配。文档和模板保存时检查回执目标、版号及编辑必需字段，回包异常时保留草稿和原请求。追加资料快照与规则提交也核对目标和版号，重复收录可指向已有资料。会话、轮询和附件完整性检查仍由各入口负责。[后台调度](../apps/server/src/background-tasks.ts)统一首次触发、定时检查、忙时跳过及停机等待。导出复用工作线程，维护任务每轮启动独立线程，状态、失败处理和重试周期按任务分别管理。

## 本机所有者与会话

部署者通过[终端命令](OPERATIONS.md#首次登录与恢复访问)签发一次性码。初始化和恢复各有指定用途，仅最新一枚可用，10 分钟过期。常规服务没有发码接口、预设账户或公开注册。所有者 ID 在服务端生成，部分唯一索引限制一个所有者，改密保留 ID。

当前源码的[服务入口](../apps/server/src/main.ts)按运行方式选择所有者命令提示。Linux Docker 安装器写入 `PRISM_DOCKER_INSTALLER=1`。旧配置的 `PRISM_UBUNTU_INSTALLER=1` 仍有效。未登录的常规 Web 请求带 `X-Prism-Request: web` 时，会话和登出响应可附带 `ownerSetup`（`installer`、兼容旧配置的 `ubuntu`、`compose` 或 `source`）。[设置页](../apps/web/src/auth/OwnerForm.tsx)只展示对应的固定命令。此提示不包含目录、设置码或命令文本，不参与身份校验。向导检查的无标记会话响应保持原格式。

仅[本机测试入口](../scripts/dev-admin.mjs)在新的 SQLite 内存库中创建固定测试账号。它绑定 127.0.0.1，端口默认为 8788，可用 `PRISM_DEV_PORT` 调整。忽略常规服务的数据路径和端口，拒绝生产及 Prism 容器环境，启动脚本不随镜像分发。登录仍通过原有校验和限速。测试实例使用 `prism_test_session`，启用本机 MCP 的测试实例使用 `prism_agent_test_session`，常规本机服务使用 `prism_session`，隔离 HTTPS 网关使用 `__Secure-prism_session`。服务端在测试会话响应中标明 `temporary`，供界面提示数据生命周期。

| 同源接口 | 行为 |
| --- | --- |
| `GET /api/v1/auth/session` | 未设置时返回 setup，未登录时返回 anonymous。仅有效会话返回用户名和剩余毫秒数 |
| `POST /api/v1/auth/setup` | 一次性码、用户名和密码换取首个会话 |
| `POST /api/v1/auth/login` | 校验用户名密码，轮换当前浏览器的会话 |
| `POST /api/v1/auth/recover` | 恢复码和新密码换取新会话，撤销该用户所有旧会话 |
| `POST /api/v1/auth/logout` | 删除当前会话并清除 Cookie |

- 初始化、登录和恢复按接口与来源 IP 各限每分钟 5 次，超限返回 429。计数保存在单进程内，进程重启会清零。会话查询和退出独立可用。默认 API 只接受本机 Host，写请求还要求同源 Origin 和 `X-Prism-Request: web`，不开放跨域。Vite 代理保留 Host。其余已注册的 API 路由默认校验会话，通过后由服务端设置 ownerId。
- 密码使用 [Node scrypt](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback) 异步处理，独立 16 字节随机盐，scrypt-v1 参数为 N=32768、r=8、p=3，见 [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)。异步计算后在写事务内重验凭据或码，保证改密、消费码、撤销和创建会话一起提交或回滚。
- 一次性码与会话分别使用 32 字节随机值，库内只存 SHA-256 摘要。会话绝对有效期 12 小时，服务端逐次检查。Cookie 使用 HttpOnly、SameSite=Strict 和 Path=/api。本机 HTTP 不带 Secure。Web 重新获得焦点或到期时复核登录状态，API 响应禁止缓存。隔离恢复时撤销旧会话和一次性码。公网 HTTPS 和真实客户端仍待验收。

## 所有者的文档库

首版每位用户拥有一个 library。创建账号或升级旧库时分配。会话里的用户 ID 决定查询范围，正文写入不能指定作者、库 ID 或权限。顶层文档默认私有，子文档记录继承关系。以下 Web 接口仅供所有者使用。Agent 通过独立的 MCP 入口按授权访问，不可移动文档。

| 路径 | 参数与结果 |
| --- | --- |
| `GET /api/v1/documents` | 省略 parentId 列顶层，指定后列直接子页。按创建顺序返回摘要与 hasChildren，limit 为 1–100，默认 50。next 非空时用作下一次的 after，游标必须属于同一父页和库 |
| `GET /api/v1/documents/:id` | 取得当前修订的标题、Markdown、稳定 ID、父 ID、作者、版号和毫秒时间戳。指定 ancestors=1 时返回 page 和 ancestors，后者只含从顶层到直属父页的 ID 和标题 |
| `POST /api/v1/documents` | 提交 requestId、baseVersion=0、title 和可选的 parentId、markdown、tags、properties、template，成功返回 201 |
| `PATCH /api/v1/documents/:id` | 提交 requestId、当前 baseVersion 和需修改的标题、正文或元数据，成功返回新修订。此接口不可改父级 |
| `GET /api/v1/documents/lookup` | 按 query 匹配标题，返回稳定 ID、版号和可见父路径，支持 after 与 limit。仅所有者 |
| `GET /api/v1/documents/:id/references` | 可选 version，返回该版的锚点、去重出链和当前文档形成的反链。仅所有者 |
| `GET /api/v1/documents/:id/revisions` | 仅所有者。按版号倒序分页，before 为不含该版的正整数上界，limit 为 1–100，默认 30。返回 items、next 和 currentVersion，摘要不含正文 |
| `GET /api/v1/documents/:id/revisions/:version` | 按版号读取完整标题、Markdown、作者、时间、当前版号和可用的恢复信息。缺失版本返回 404，不回退到当前版 |
| `POST /api/v1/documents/:id/restore` | 提交 requestId、baseVersion、较早的 sourceVersion 及可选单行 reason（最多 500 个 UTF-16 码元）。成功返回新增的修订 |
| `GET /api/v1/documents/:id/permissions` | 返回基准版号、库内树版本以及每条有效连接的上限、本页设置、实际权限、继承来源、跟随后代与例外分支 |
| `POST /api/v1/documents/:id/permissions` | 提交 agentId、setting、requestId、baseVersion 和 treeVersion。setting 为 inherit、none、read 或 write |
| `POST /api/v1/documents/:id/move/preview` | 提交新 parentId，顶层用 null。返回新旧位置、子树规模、权限变化、保留的显式例外、附件和独立资料影响、是否扩大及 previewToken |
| `POST /api/v1/documents/:id/move` | 提交 parentId、requestId、baseVersion、treeVersion、previewToken、acceptExpansion。事务内重算，发生扩大时必须明确同意 |

- 首版标题去掉两端空白，最多 200 个 UTF-16 码元。正文最多 512 KiB，按 UTF-8 计算，直接保存源码。渲染过程不回写正文。Markdown 预览使用 react-markdown 和 remark-gfm，禁用原始 HTML 和图片自动请求，外部网页链接须主动点击。
- 创建和修订用 SQLite 写事务串行校验。documents 保存稳定身份、单父级和当前版指针。revisions 按版本保存完整快照、作者、请求标识和内容指纹。复合外键限制同库父级和匹配的当前修订，创建或移动时父页必须已存在。触发器拒绝循环，备份与恢复还会检查所有节点能否从同库顶层到达。
- 同库相同请求标识与相同参数重试返回原来提交的版本。改用其他参数返回 409 request_reused。正文写入的过期基准返回 409 conflict 和本用户可读的最新版。无访问权的文档、父级和游标统一返回 404，不包含标题和路径。缺少会话的读取返回 401。写入失败回滚并隐藏内部错误。
- 文档修订与其他操作共用[请求标识和指纹规则](../packages/core/src/requests.ts)。连接使用独立命名空间。文档根据原修订重放，审核、规则、资料、模板、树变更与回收在业务写事务内记录回执，分别检查当前权限。SQLite 已自动结束事务时，[事务包装函数](../packages/database/src/transaction.ts)保留原始异常，避免再次回滚掩盖原因。若写入与回滚均失败，关闭故障连接以隔离未提交内容，并保留两次异常。
- Web 用一次详情请求获取阅读页及祖先摘要。两者从同一 SQLite 读快照取得。若服务回退后只返回旧格式的单页内容，已打开的标签页会逐层读取父页。仅所有者可以完整回溯祖先，MCP 按可见范围构建路径。目录加载更多时，如果末项已被移走或回收导致游标失效，会从第一页重新读取需要显示的批次一次。若父页也已不可用，保留重试入口。
- Web 默认可视化编辑，也可切换到 Markdown 源码或独立预览。草稿保留在当前标签页内存，切换页面、保存失败和版本冲突均可继续编辑。刷新或关闭页面时提示未保存修改，确认退出或会话到期清除工作区。不得将草稿当作持久化备份。
- 新建已提交但响应丢失时，原请求标识可以定位到已创建的文档。若草稿有改动且服务器已有后续修订，Web 回读第一版，以它为基准比较用户输入和最新版本。未更改的字段沿用最新版。合并时保留显式清空的属性，避免更换模板时重新填入默认字段。无法读回第一版时保留草稿和原请求。
- 修订历史和内容恢复仅供所有者使用。Web 固定链接使用 `#doc/<id>/revisions/<version>`。比较使用有界逐行差异，包括原始换行符。长文改为独立翻页查看两版源码。翻页或跳页时，当前侧从该页首行显示，另一侧保留滚动位置。当前文档有草稿时禁止从历史页直接恢复。预览后若当前版已变，需重新核对再确认。
- 恢复在写事务中检查重试和基准版号，复制来源标题、正文、元数据、锚点和出链。当前所有者署名，来源和原因与新增修订一起提交。文档 ID、位置、授权和中间修订不变。备份和恢复时核验来源。Agent 只能读取当前内容，工具不返回恢复原因或历史列表。
- [升级、备份与恢复](OPERATIONS.md)使用 SQLite 一致快照，包含已提交的 WAL 记录。恢复先在父目录独占目标名称，再创建目标和目录内的恢复标记。核验摘要和数据库后，在恢复副本中撤销旧连接与会话后才提供服务库。最终通过同目录硬链接发布，目标已存在则拒绝覆盖。原库授权不变，需另行撤销。附件维护、导出、所有者恢复访问均只打开已有库。

## Markdown 编辑

可视化编辑器失焦后用当前草稿重新解析，保留普通文本节点供浏览器撤销。若一次输入拆成多个 Markdown 节点，只重建被拆分的编辑片段，避免旧的重做操作重复插入。插入文档链接时，编辑器会比较选区外链接与图片的源码位置、类型、目标和标题，按首个有效定义解析引用式链接。同名定义导致其他引用改向时保留原草稿。

文档源码、资料、模板和规则共用[文本框选区处理](../apps/web/src/hooks/useSourceText.ts)。对含 CR 或 CRLF 的文本，按输入框在内存中暂存最近的局部修改。浏览器撤销或重做时，只有还原原始换行后的显示文本与浏览器结果一致才采用该记录。多次修改的显示文本相同时优先匹配浏览器恢复的选区。重新挂载输入框或超出暂存范围后，无法匹配的操作按当前文本差异处理。

- [共享解析包](../packages/markdown/src/parse.ts)使用 unified、remark-parse 和 remark-gfm 解析 GFM，以原始 UTF-16 位置标记候选章节、段落和内部链接。顶层标题开始一个章节，遇到下一个同级或更高层标题时结束。[定位规则](../packages/markdown/src/anchors.ts)优先匹配唯一的原始标题或段落。仅在相邻边界明确时保留孤立修改的 ID。原文完全未变时沿用所有定位，包括重复段落。正文改动后，对重复、拆分、合并或定位不明的片段使用新 ID，旧链接提示位置缺失。
- [可视化正文](../apps/web/src/documents/VisualEditor.tsx)直接显示标题、段落、强调、列表、任务项和表格。可编辑的文本以 Markdown 源区间为单位。加粗、斜体、删除线、行内代码和二级标题工具作用于单个文本段中的选区。代码、原始 HTML 及不能准确映射的片段可切换到对应源码。图片不自动请求，原始 HTML 不执行。
- [清空文本](../apps/web/src/documents/visualText.ts)时，编辑器按语法树去掉空格式标记。删除位置两侧都有内容时，重新解析候选 Markdown，核对剩余文字、行内格式、代码和链接。无法保留原有含义时，保留原文并在源码中选中待改片段。自动切换时，按住退格键或 Delete 产生的重复按键不会继续删除源码。段落消失时保留同一容器内后续段落的节点，包括嵌套引用块。清空下划线式标题后保留同级的井号标题。空任务用一个编码空格 `&#32;` 保持 GFM 勾选语义，补写时替换这个空格。用链接替换整段格式文字时，通常将格式放在链接文字内。工具栏和 `[[` 共用链接插入规则。紧邻英文感叹号时，保留可用的外层格式或转义感叹号，避免误生成图片。链接前的可编辑文本会将转义后的感叹号和反斜线映射到对应的源码位置。
- 表格按表头列数和对齐方式显示。空白单元格和短行中缺少的单元格均可直接填写，只有输入后才补分隔符。撤销补写时，仅移除本次添加且未被后续列使用的分隔符。简写表格首尾格用字符实体保留边缘的空格和制表符，避免补写时将行首缩进解析为代码块。替换格内加粗、斜体或删除线文字时，如果留白会使标记失效，就将留白移到标记外，内容全空时去掉失效的标记。超出的列保留在源码中，可从提示跳到第一处多余内容。预览和阅读保留单元格内的显式换行。
- 可视化模式和源码共用现有草稿。输入时只替换相应片段，切换模式不提交。源码输入框展示 LF 行尾，[区间编辑](../packages/markdown/src/edit.ts)保留未修改的 CRLF、CR、LF 和尾部空白。表格单元格的字面竖线和换行会编码为单元格内容。跨段或复杂结构调整应使用源码。模板弹窗由工作区持有，导航时检查未保存输入、写入中和结果未知的操作。输入 `[[` 或选择链接按钮可按路径区分同名目标，插入前重新解析，避免破坏已有引用或代码围栏。
- 文档链接为 `#doc/<id>`，可加 `/revisions/<version>` 固定版本，再加 `/anchors/<anchorId>` 指向章节或段落。省略版号表示跟随当前版本。改名和移动不改文档 ID。正文与索引、修订和当前指针在同一事务写入。反向链接只取引用方的当前版。完整网址仅在与服务端确定的实例源和根路径精确匹配时作为站内引用。持久索引仍基于原始相对路径，完整网址在读取和导出时解析。反查将可见文档 ID 与固定实例地址的 FTS5 查询结果相交，再核对 Markdown 链接节点。正文里的文档和资料链接都要求目标地址按字面出现，转义或实体编码的仿写不作为内部引用。原文、旧版索引与备份格式均不改写。授权只看连接与页面规则，不随链接传递。
- 读取或搜索时，Agent 不能取得不可见目标的补全信息。Agent 读取正文、标题、属性、模板和目录时，指向不可见文档或无权读取的资料的内部路由替换为 `#unavailable`。文档可见但不能读历史时，作者写入正文的固定版路由可以保留，Agent 的出链列表不补全其历史内容。字面搜索时对全部内部路由做统一替换。正文中已写入的标题、别名和摘录仍是文档内容。固定历史的阅读权限仍仅限所有者。
- Agent 修订文档元数据或追加资料快照时，[字段核对](../packages/core/src/projected-input.ts)只为原样回传且可唯一匹配的遮盖值保留原文。属性值按原属性名匹配。可见链接不妨碍写入 `#unavailable-on-linux` 等普通文字。改动后的遮盖文字、授权变化导致的不匹配或歧义返回 `unavailable`。明确替换字段或清空集合仍按原有写权限处理。请求指纹使用提交参数，资料查重使用实际保存内容。

## 变更记录和建议审核

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/changes` | 所有者查看逐版变更。latest=1 只列每篇最新修订，rootId、authorId 可选，作者 owner 代表所有者。支持 after 和 limit |
| `GET /api/v1/proposals` | 所有者按 pending、accepted、rejected 查看建议和采纳条件，支持 after 和 limit |
| `POST /api/v1/proposals/:id` | 以 requestId、建议原始 baseVersion 和 decision（accept 或 reject）逐条处理 |
| `POST /api/v1/documents/:id/confirm` | 以 requestId 和 baseVersion 确认文档当前修订，原确认时间不被重试覆盖 |

- [Reviews](../packages/core/src/reviews.ts) 区分已确认的修订和用户批准接受的建议。只有采纳时写入正式文档。写锁内检查原建议、目标、基准版本及连接的现行可见性，采纳记录、署名、修订和索引同时生效。确认时间 confirmedAt 附在原修订，下一版和恢复版均不继承。
- 新建 API Key 连接时 access=suggest 映射为 read 和服务端 suggestOnly，不能自行指定 suggestOnly 或借文档权限变成 write。已有 API Key 与 OAuth 的 write 上限均允许精确替换段落。OAuth 没有额外建议范围。段落 ID 必须属于当前修订，并指向未被权限遮盖的完整段落。服务重新解析替换后的 Markdown，拒绝越过指定段落边界的输入。
- 变更记录的分页边界消失时返回 409 cursor_changed，Web 保留筛选条件，重新读取首页并提示。历史页恢复可见时重新核对确认状态，避免正文与时间线显示不一致。变更记录只列当前在用的文档，按时间和稳定标识倒序分页。返回当前路径、实际署名、当时版号、现行版号及变化类别。被撤销的作者仍保留署名。待审和被拒绝的内容不会进入普通修订、检索、导出或反链。

## 本机导出与兼容存储

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/exports` | 仅所有者可查看导出状态、文件数量和完成时间，不暴露目录、正文或错误详情 |
| `GET /api/v1/maintenance` | 仅所有者。查看最近通过恢复演练的自动备份、保留策略、巡检结果、下次执行时间、失败类别及本机磁盘余量。只读，不接受参数 |

- 部署者显式启用后，[工作线程](../apps/server/src/export-service.ts)复用独立数据库连接。首次运行、上次完整核验结束五分钟后及手动重建时逐文件核验。如果系统时间早于上次完整核验时间，下次检查也会全面核验。如果内容代际在准备文件或取得写锁前已经变化，任务清理临时文件，后台保留上次完成记录并进入 `pending`，由同一线程在下轮检查重试。事务回滚失败仍使线程退出。线程异常退出后下次检查重新启动并完整核验。关闭服务时等待当前任务结束。
- 启动时主线程读取上一份清单。此后发布成功时由工作线程核对全部清单明细，主线程只接收完成摘要并按当前代际和清单摘要判断是否过期。相同内容代际下的另一轮重建若改变清单，也会触发重新检查。外层事务内生成的副本不读取或更新跨任务的修订缓存。
- [Markdown 生成器](../packages/core/src/markdown-export.ts)在一个读快照中按树和资料库次序生成副本。批量读取当前版本、确认、关联和文件绑定状态，按需加载正文及锚点。增量缓存按库和阅读地址隔离，优先保留含内部链接的文档。最多复用 4,096 份未改版的文档或资料，正文合计至多 8,388,608 个 UTF-16 码元。每次重算目录、确认、关联、反链和固定历史依据，排除回收站。派生副本只用已验证的本机文件，不执行 Markdown，不抓取外链。
- [文件发布](../apps/server/src/export-files.ts)逐个检查路径。增量任务遇到无需改动且文件身份、大小、修改及状态时间均未变的副本时可复用摘要。替换或移走前仍逐个计算旧文件摘要。写锁内复查代际、清单和文件状态，安装已核验的副本，按差异更新清单。首次发布要求目标清单仍不存在。增量发布若检测到数据库在预检后有写入，会重新核验清单明细。失败时逐文件尝试回退。释放锁后清理前再复核移走的原件。若外部编辑器在替换过程中改写旧原件，保留发生冲突的副本并报告冲突。SQLite 写入与多文件改名不具备跨文件系统原子性。服务启动或重试不会自动删除未知暂存目录。
- [显式迁移](../packages/core/src/delivery.ts)遍历所有历史绑定摘要。[S3 适配器](../apps/server/src/s3.ts)只使用已配置的源和凭据文件，按内容摘要条件写入并回读，不自动删除旧副本。权限检查先于下载，对象等待后再核对当前会话或连接。MCP 允许短时间复用一个已核验对象的后续块，每块重新授权。凭据不进入 SQLite、导出和 API。恢复只使用本机备份副本，重置存储目标与导出记录。配置和重试见[运维说明](OPERATIONS.md#切换附件存储)。

## 自动备份与巡检

- [持久服务入口](../apps/server/src/main.ts)监听成功后启动[调度器](../apps/server/src/maintenance-service.ts)。只在所有者已初始化时执行已启用的计划。启动时及之后每分钟检查一次，已有工作线程运行时跳过。关闭时等该轮完成。临时测试实例不运行定时任务。
- [调度状态](../packages/database/src/maintenance-state.ts)单独保存在数据目录下的 `maintenance.sqlite`。工作线程独占这份状态库，避免两个进程同时执行或清理。开始时写入中断标记，在清理期间按已移除的副本保存进度，整轮结束后才清除中断标记。按尝试开始时间及当前间隔计算下次计划。错过多轮只补一次。状态库和自动备份登记不进入知识库快照。缺失主库但存在维护文件时拒绝初始化。调度状态库缺失但仍有备份登记或关联日志时，拒绝另建状态库。任务运行期间复核状态文件身份。
- [执行器](../apps/server/src/maintenance-job.ts)检查预留空间与数据库文件身份。记录已配置备份目录的设备号及目录标识，跨重启检查，挂载丢失或被替换后暂停写入。[巡检](../packages/database/src/maintenance.ts)以只读连接检查原库，使用临时一致副本执行全文索引等核验，按库内记录流式核验全部本机历史文件。定时巡检还轮流恢复在册副本，每轮选取最久未演练的一份。新自动备份每份均独立恢复并重读，成功才登记。针对当前 Schema，从空库迁移生成必需对象清单，再在受检副本上准备实际存储语句，避免仅因 SQLite 页结构完整就判定可用。不访问 S3 或模型。清理预览仍不触碰附件存储。
- [登记与保留](../apps/server/src/backup-catalog.ts)在 `automatic-backups/` 下保存本实例登记，核对源库、备份目录和快照文件身份。只有部署者显式允许、此次新副本通过恢复、登记正常且巡检未报告失败时才清理。将调度历史中预期的登记与磁盘实际记录比对，识别消失或变更的条目。候选及最新保留副本重新通过演练后，从最旧的候选开始逐份隔离，复核保留副本、候选身份与登记集合，再按已核验的清单移除。异常时停止，不把手动副本或残留目录当作自动备份。
- 状态接口只读内存中的维护摘要。最近恢复点是自动备份开始时间的估计值，另列上次演练通过时间。查询和刷新不会启动维护。进入详情时等待新响应，不将侧栏缓存直接当作最新恢复点。页面不显示物理路径、文件名清单或异常堆栈。手动备份和升级前备份仍须由部署者单独管理。

## Prism 规则与发布

[官方 Skill](../packages/core/skills/prism/SKILL.md) 的 ID 和名称均为 `prism`，当前为第 1 版。它随服务提供，只读，不写入数据库，也不改变自定义规则的分页、发布版本或连接授权。所有者可在“Prism 规则”中单独下载原文件。下载沿用已有导出接口 `GET /api/v1/skills/prism/export?release=1`，仍须登录。

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/skills` | 按 after 和 limit 分页查看所有者的自定义规则最新记录，默认 30 条 |
| `GET /api/v1/skills/agents` | 当前可选的活动连接 |
| `GET /api/v1/skills/:id` | 按可选 version 查看指定记录、历史摘要和只读建议 |
| `POST /api/v1/skills` | 以 baseVersion 0 和 requestId 新建草稿或由所有者直接批准发布 |
| `PATCH /api/v1/skills/:id` | 核对 baseVersion 和 requestId，保存草稿、发布、停用或回滚 |
| `GET /api/v1/skills/:id/export` | 按当前 release 下载静态 SKILL.md，旧发布版返回 409，已停用返回 404 |

- [Skills](../packages/core/src/skills.ts) 对每条自定义规则按所有者操作产生连续 version。只有 publish、rollback 增加对外的 release。publishedVersion 是当前生效的所有者记录，草稿保留此前指针，停用时清空。发布与回滚都要提交非空的显式连接名单，回滚从曾经发布的记录复制正文，不恢复原授权。
- 连接只能查看有效的获准发布版，无权或已停用时拒绝读取，不返回版本提示。公开目录没有草稿、接收者与建议。父文档和模板按当前权限单独过滤。建议按提交时的发布版和连接保存，不能自动写入规则。
- 自定义规则导出包含规范名称、用途、规则 ID、发布版和正文，省略连接、结构化目标和建议，屏蔽内部文档与资料路由。选择静态文件的客户端需单独安装和更新。Prism 不安装客户端 Hooks，不运行外部 Agent。验证路径见[客户端适配](design/skills.md#一份规则如何到达多个客户端)。

## 全文与关联检索

Web 记住已提交查询的文档范围和关联对象标识，重新进入、提交搜索或重试时刷新标题。标题读取失败时也可单独重试，保留结果页。仅按标签或属性筛选时，命中摘要来自实际匹配的字段。同时指定两者时显示属性。中文排序会识别“非现行的正式版”“不是‘正式版’”“不再属于正式版”等明确否定的标记，这些标记本身既不增加现行材料的分数，也不代表材料已经过期。否定词后整句加引号时，否定范围包括引号内的生效和废弃说明。“并非「已废弃」，当前有效”按现行材料排序，其他标签中明确的废弃标记仍优先。“非当前有效的「正式版」”整体不加分。例如“并非「正式版已生效」”不加分，“非「正式版」已生效”和“非正式版已生效”中独立的生效说明仍参与排序。

多词检索按完整字段打分排序。选择展示片段时，优先匹配完整短语，再比较实际片段中覆盖的查询词数。正文摘要最多取 250 个 Unicode 码点，必要时前置省略号。[原文高亮](../packages/contracts/src/search.ts)将规范化后的词映射回可见片段的原始字符，Web 将重叠命中合并显示。命中章节标题或代码块时不附带其他段落的定位。语义命中的行按原文区间匹配段落，可定位列表、引用块和多行段落中的续行。向量缓存按查询向量维度区分，兼容旧键中维度相同的条目。

| HTTP | 行为 |
| --- | --- |
| `POST /api/v1/search` | 所有者查询当前文档与资料。请求体使用 [SearchRequest](../packages/contracts/src/search.ts)，默认每页 20 条，最多 50 条，允许空条件浏览 |

- Web 和 MCP 的 prism_search 共用 [Search](../packages/core/src/search.ts)。先计算该连接可见的在用文档与独立资料 ID，再做关系过滤和 FTS5 召回。rootId、tag、property 只用于文档。属性名与值按规范化后的精确值匹配，未填写、未验证、不适用与没有该属性分别处理。related 查文档的出入链接、当前关联和引用的资料，或由资料回查使用它的文档。关系的两端都要有权限。
- [SQLite 投影](../packages/database/src/search.ts)先遮盖内部目标，再按 NFKC 和小写将每个 Unicode 码点编码为独立 token。字面匹配要求空白分词后的短语全部命中。标题、Markdown、标签、属性和资料标题、出处、作者、发布时间、正文参与检索。按授权后的局部字段和文字匹配度重排，无全库词频。结果保留版本、片段和可用的段落定位。路径遇到不可见的祖先即停止。游标绑定查询条件、库、访问者和排序后的完整可见命中。单纯语义状态变化不打断翻页，命中或顺序改变返回 cursor_changed。
- 默认仅在可见范围、关系和精确字段筛选后没有字面匹配时，尝试[中文近似检索](../packages/core/src/chinese-search.ts)。以分词、相邻字对和有限的近义词生成 FTS5 条件，组内取并集、组间取交集。再按实际字段逐组核对字符覆盖、编号和显式症状。以空格或“的”分开的首个项目限定词可以在同一个可见上级标题中完整命中，包括型号或操作词。无分隔时允许有限的连续上级标题前缀，首段开头不能完全缺失。条目本身也必须命中中文。混合检索已载入全部候选时复用同一规则。详见[实测及边界](SEARCH-QUALITY.md)。
- `strict: true` 仅适用于文字模式，关闭近似匹配，纳入缓存键和游标。存在近似结果时返回 `expanded: true`，相关条目给出可在片段中核对的 `matchedTerms`。排序考虑字段权重、词语紧邻和材料标记。标题、标签或特定状态属性标明旧版时可返回 `historical: true` 并在一般查询中降权，仍只查当前版本。纯筛选查询无需匹配词。
- 一次查询的可见范围、筛选字段、标题、正文与命中定位来自同一读快照，字面与近似两轮可复用关系过滤和可见标题。调用本机模型前结束读事务。所有者不指定子树或关联对象时，先确定库和对象类型，仅针对 FTS5 命中键按主键核对所属库、在用状态和版号，然后加载内容。查询词只做一次与索引相同的规范化，字段预筛最多编码规范化后的前 64 个码点，再核对完整字段。只查资料且未指定关联文档时跳过文档树。Agent 查询始终按显式可见 ID 限定，仅将相邻的已授权索引行合并成范围，范围间的空隙不会被纳入。
- 同一次查询复用已核对的祖先链，Agent 路径遇到不可见父页即停止。分页校验值按有序结果逐条计算，保留已有游标格式。嵌套于外层事务的查询不复用或写入跨请求缓存，防止回滚后再次出现相同的代际与版号时读到未提交内容。
- 普通文字检索续页前重新核对身份、查询条件、访问范围、树版本、资料版本、内容代际和相关实例地址。每个 Search 实例最多保留 4 份排名，缓存数据合计不超过 4 MiB，不含 JS 对象开销。单份完整结果序列化超过 1 MiB 时，无关联条件的文字查询可只存有序类型和 ID，按页重新生成摘要。超出总预算、数据变化或缓存淘汰时重新查询并比对游标。混合搜索不复用排名。规模实测见[性能记录](PERFORMANCE.md#检索)。
- [语义检索](../packages/core/src/semantic.ts)默认关闭。非空查询选择 hybrid 且有本机配置时，按标题和分行正文片段计算余弦相似度，取每个对象最相关的片段，阈值 0.65。每次新查询最多补 96 个不同的未缓存内容片段，单批至多 16 个。按条目先处理标题与首个正文片段，再处理剩余片段。文字命中最多加 4 分，纯语义命中沿用余弦分数。每次模型等待前后重新核对会话或原令牌及连接身份，并检查树版本、资料版本和内容更新代际。任何计数变化都重新计算可见结果并核对，未变时复用本次请求已经加载的正文。缓存用内容摘要识别片段，不把迟到向量绑定到新修订。翻页重新计算查询向量，仅使用已有内容向量。只有新查询才补齐未索引片段。文本优先，混合检索的 semantic 状态区分 off、disabled、partial、ready 和 unavailable。服务异常或超过 10 秒等待预算时回退离线结果。取消请求时停止等待，不写入迟到的向量批次。部署与重建见[运维说明](OPERATIONS.md#检索和本机向量化)。

### MCP 搜索上下文

仅 MCP 的 `prism_search` 接受 `context_chars`。省略时沿用普通查询，Web 的 HTTP 请求不接受这个字段。显式使用时，MCP 调用 Core 的 `discovery.withContext`，默认返回 3 条、最多 5 条。基础排名、摘要和语义回退规则共用。游标绑定模式和预算。筛选使用授权后的候选，续页按原有排名核对，不冻结确认状态或引文权限。

[上下文投影](../packages/core/src/search-context.ts)与文字命中在同一个读快照内完成。混合查询在模型等待后重新核验会话、库、代际和可见范围，最终核验与当页取证共用读快照。排名缓存不保存上下文。通过独立资料权限过滤引文后，每篇文档最多取两条。资料命中与引文在本页按资料 ID 和快照号复用，只有定位的当前快照只需标题和版号。返回的 `currentVersion` 与引文的 `snapshot` 各自标识当前和引用版本。资料条目可附原始地址 `originUrl`，MCP 另外按服务地址生成固定版链接。不会跟随外部地址或把引文内容额外送去向量化。

每页允许 1 至 8,000 个 Unicode 码点的正文及完整摘录。先给各条目留出正文空间，再按排名安排完整摘录，余量补给尚未完整展示的正文。预算或每页条数变化会重新计算各条目的窗口与摘录。纯语义正文命中记录本次请求内遮盖后的实际位置。放不下整篇时，[原文窗口](../packages/core/src/search-excerpt.ts)只截取模型命中的正文片段，避免用相同开头猜测位置。普通摘要、标题、定位、路径及 URL 另计。截窗前遮盖内部目标，尽量保留完整命中并标记正文截断。无法原样展示的摘录整体省略并标记。详细字段和后续读取见[调用示例](design/mcp.md#搜索时取回交接依据)。

## 子树回收站

只有所有者可用。普通文档查询使用 live_documents 视图隐藏整个回收批次，历史、附件、修订索引和授权记录留存。仅移入回收站不影响其他入口和独立资料权限。连接管理仍可撤销原入口位于回收站的连接，撤销后该连接的全部访问失效。批次分开冻结，先移入回收站的子树不会被后来移入的父树带回。

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/trash` | 按回收时间列出批次根、原父节点、修订号和文档数量 |
| `GET /api/v1/documents/:id/trash/preview` | operation 为 trash 或 restore。预览文档、当前附件数量、关联和引用的资料及受影响的连接 |
| `POST /api/v1/documents/:id/trash` | 提交 operation、requestId、baseVersion、treeVersion、sourceVersion 和 previewToken。返回批次根 ID 和操作 |

恢复预览会在立即写事务内模拟恢复，计算当下实际权限后整体回滚。确认时重新计算，核对预览签名、所有后代版号及树和资料版本。父页仍在回收站时返回 409 parent_trashed。恢复到原位置，按当前父页权限、已有例外和有效连接上限重新计算访问。转移、版本变化与重试记录原子提交。无永久删除接口。移入和恢复提交期间，Web 阻止站内导航。结果未知时保留原请求供重试，离开前提示用户确认。

## 独立资料、引文和本机附件

Schema 11 保存资料、只追加的快照、独立授权、文档关联、固定引文和附件绑定。资料和文档共用所有者会话，连接只经 MCP 访问。所有写入都由服务端确定身份。收录、改权和关联在写锁内重新验证权限并以请求标识和内容摘要去重。

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/sources` | 按 query 搜索可见最新版的标题、链接、作者、发布时间和原文。after 按资料 ID 翻页，limit 默认 30，上限 100 |
| `POST /api/v1/sources` | baseVersion 为 0，可携带 documentId 和 documentVersion 指定首次收录位置。重复时返回可见原资料 ID，不改关联或授权 |
| `GET /api/v1/sources/:id` | 按可选 version 回查快照、附件和当前可见关联文档 |
| `POST /api/v1/sources/:id/snapshots` | 校验 baseVersion 并保存完整新快照，可用 removeAttachmentIds 移除原附件，用 uploadIds 追加或同次替换 |
| `GET /api/v1/sources/:id/permissions` | 列出活动连接的访问上限和独立授权 |
| `POST /api/v1/sources/:id/permissions` | 用 baseVersion 和 sourceVersion 检查快照和授权状态，按连接修改或撤销访问 |
| `GET /api/v1/documents/:id/sources` | 当前关联资料、文档基准版与关联版本 |
| `POST /api/v1/documents/:id/sources` | 按文档和关联版本挂载或解除，不改正文、历史引文和资料权限 |
| `GET /api/v1/uploads` | 单文件和分块上限（字节） |
| `POST /api/v1/uploads/:id` | name、size、offset 和 application/octet-stream，顺序分块上传，重复块须内容相同 |
| `GET /api/v1/attachments/:id` | 按逻辑 ID 核验可读性与完整性，以二进制附件下载，禁止内联执行 |
| `GET /api/v1/attachment-storage` | 仅所有者。按内容统计在用、回收站、历史、未绑定和上传暂存，单列缺失或大小不符 |
| `GET /api/v1/attachments/:id/uses` | 仅所有者。按同库同内容查询全部版本的逻辑绑定，按序号升序分页，after 为上页 next，limit 默认 30、最大 100。generation 变化时从第一页重新加载 |

- 收录需标题和至少一项依据（HTTP(S) 链接、正文或文件）。服务不抓取链接。查重先过滤权限，再比对去片段的规范链接，缺链接时按去首尾空白的原文和作者，再缺原文时按每版所有绑定文件排序后的摘要列表，保留相同摘要的出现次数。纯附件查重按可见快照的实际绑定核对，兼容旧版仅记录新增文件摘要的快照，无需改写历史。追加快照必须明确指定已有资料和基准版本。原样重试返回首次结果。
- 独立收录初始私有。从文档首次收录复制当时有效授权一次。后续资料读取独立检查，文档移动、挂载和解除均不扩权。收紧文档权限时展示跟随该设置的分支上仍有独立权限的关联或引用资料，可选 syncSourceIds，按 sourceVersion 防止过期确认，只能降低同一连接的权限。
- 文档创建或修订可用 uploadIds 绑定附件，用 citation 追加一条带 sourceId、snapshot、locator 的引文，可选 quote 必须逐字出现在可读快照。备份和恢复逐条核对各版引文与所引用快照的原文。后续修订默认继承引文与文件，恢复从指定历史版完整复制。读取按资料权限隐藏整条引文，不能访问的资料不参与搜索、关联计数或反向列表。Agent 无权通过文件 ID 读取已经不在当前文档上的历史附件。
- Web 上传等待 S3 写入并回读后，标记可绑定前重新校验原会话。会话失效返回 401。重新登录后可重试同一上传，已发出的存储请求无法撤回。
- 修订时可用 `removeCitation: { index, expected }` 选择当前可见引文，序号从 0 开始。提交值必须与当前投影和完整原文均一致。隐藏条目保留，选中内容被遮蔽或位置变化时拒绝。可同时给出 citation 原位替换。移除最后一处该资料的引文会使涉及资料的旧授权预览失效。普通关联、独立授权和正文链接保持不变。
- 文档修订和追加资料快照允许按上一版的逻辑附件 ID 提交非空、无重复的 removeAttachmentIds。保留项按原顺序复制，新增文件按上传列表追加，按最终集合检查数量和纯文件资料依据。移除记录、各版绑定和请求回执同事务提交。备份与恢复逐项核对继承、新增、移除、顺序和恢复来源。还要核对单版数量、绑定序号的分页范围及各版资料至少有一项依据。旧 Schema 继续用原来的完整继承规则。
- [附件盘点](../packages/database/src/attachment-inventory.ts)按本机摘要去重。一个内容按在用、回收站、仅历史的优先级归类，按记录大小统计。异常数是其中的子集。无绑定对象和未完成上传只做清理预览。持久库盘点由只读工作线程完成，打开数据库前和读取结束时复核路径、设备号及文件标识。同库同一导出代际共享进行中的扫描，写入导致代际变化后发起的刷新会等待下一轮扫描。响应前复核所有者会话。只查本机普通文件元数据，不读取正文、不访问远端或删除文件。引用位置按每版实际绑定返回，回收站项恢复后才能打开。
- Web 读取正文后加载关联。版号不一致时隐藏对应的关联列表并自动重读一次，仍有变化则保留手动重试入口。文档显示当前引文用量，满额时仍可关联资料。核对窗口固定打开时的引文。相同位置换成同一快照的另一条引文时，窗口保留原内容并提示变化。资料快照保存期间阻止站内跳转和退出登录，结果未知时离开须另行确认。
- 默认每个附件 64 MiB，按 PRISM_MAX_ATTACHMENT_BYTES 调整。每块最多 512 KiB，每个文件最多 8,192 块，配置超过 4 GiB 时按 4 GiB 公告并执行。若接收当前块会导致剩余块无法容纳余下内容，返回 too_large 并保持原偏移。单版至多 16 个文件、100 条引文。上传标识限当前进程和提交者，一小时未活动失效。绑定或重复收录事务提交后释放在传名额，分块重试使用独立、有界的回执缓存。详见[上传配额](OPERATIONS.md#资料与附件)。完整文件按 SHA-256 存储在 attachments 目录，逻辑绑定随快照或修订提交。保留历史，不自动删除已完成的对象。备份恢复校验全部历史绑定文件。

## 模板与属性

| 路径 | 所有者操作 |
| --- | --- |
| `GET /api/v1/templates` | 按稳定 ID 分页列出最新模板摘要。after 为上一页最后一个 ID，limit 默认 30、上限 100 |
| `GET /api/v1/templates/agents` | 取得当前库未撤销的连接名称和 ID，用于单独授权 |
| `GET /api/v1/templates/:id` | 默认最新，可选 version 查看历史模板 |
| `POST /api/v1/templates` | 提交 requestId、baseVersion=0、name、markdown、可选的 description、fields 和 agentIds，默认私有 |
| `PATCH /api/v1/templates/:id` | 以当前 baseVersion 和 requestId 提交完整模板及授权名单。过期返回冲突并附最新版，重试不重复创建 |

Web 仅对空正文填入模板内容，并为尚未定义的字段补上未填写的属性。直接写入接口在创建时若省略正文和属性，可取模板正文和字段。修订时未提交的正文或属性沿用已有值；仅在首次应用或改用其他模板或版本、且无已有属性时，使用模板默认字段。清空属性后再次提交相同模板指针会保留空集合。模板 ID 和版本随文档修订保存。对模板的授权仅适用于当前版本，已应用的内容按文档权限访问。Agent 不能借此读取未授权的模板或向文档索要私有模板指针。标签与属性各最多 32 项，属性包含 name 和 state，state 为 value 时携带非空文本，其他状态为 unset、unverified 或 not_applicable。修改属性和标签按整个集合提交，省略保留原值，空数组清除。

## 逐页权限和移动

文档、修订历史、引用与反链、目录、附件绑定、文档与资料权限、移动预览、建议列表、资料、模板和已发布规则在各自的单次读取中使用同一 SQLite 快照，避免按需查询不同路径时混用两次授权状态。下载的文件内容读取和远端等待在快照之外，远端请求返回后再次核对授权。core 对 Agent 的写入重试及冲突详情按现有授权过滤正文链接和元数据，重试旧版只保留当前仍绑定的文档附件。MCP 写入回执仍只提供结果状态、文档标识、版号和链接。

新连接的初始入口写入显式规则。只读和仅建议连接初始为 read，新增或修订连接初始为 write。Schema 8 迁移对未撤销的旧连接应用同一规则，其他页面默认继承。`rootId` 仅标识初始授权页。权限管理和移动接口由所有者使用，即使暂时关闭 MCP 也需检查未撤销的授权。

- [Core 可见范围](../packages/core/src/visibility.ts)从上到下计算实际权限。最近的显式规则优先，继承没有来源时无权。write 受连接和当前 OAuth 令牌范围限制。显式 none 阻断上级授权，后代仍可另行授权。权限和移动不产生正文修订，也不会改变固定版本的正文。
- 每次 Agent 操作先读同库的 ID、父子关系和当前连接规则。单页按需查询祖先链，入口从显式授权开始筛选，子页按父级和游标读取。单次操作已核对至少 256 个节点后，遇到新目标可切换到全树计算。检索需要全局候选时仍构建可见范围。权限结果不跨请求复用。目录、hasChildren、游标、写入和请求重放按当前授权判断。与[逐次鉴权原则](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#validate-the-permissions-on-every-request)一致。
- 所有者核对连接范围时，分组统计无单独规则的叶子，保留父节点和例外规则，排除回收批次。最近更新只为当前结果中的父页查路径，祖先查询按库、文档及版号定位修订。变更记录按分支筛选时，递归步骤按父节点查子项。没有在用子页且不超过 100 版时只读取目标文档修订，再执行相同的作者、版本和游标检查。详见[分支测量](PERFORMANCE.md#变更记录的分支筛选)。
- 文档新增、移动、连接新增或撤销、显式规则变化会递增库内树版本。移动预览统计当前文档附件和去重后的独立资料，按受影响连接展示文件名、关联或引用关系及独立资料权限。
- 提交移动时复核库、目标、树版本和预览结果。另逐页核对版号与资料关联，逐份核对相关资料的快照版号和全部有效授权，即使文档或连接未列入变更清单也会核对。其他资料单独更新不影响本次预览。进程重启后未提交的预览失效。预览过期返回 409 stale_preview，缺少必要的扩大确认返回 400。位置变化、树版本、请求结果在同一事务提交。已提交请求可原样重试，跨操作复用标识返回 409 request_reused。

## 本机 Agent 接入

`PRISM_LOCAL_MCP=1` 显式启用本机入口。常规启动默认不挂载管理和协议路由。只允许回环来源和本机 Host，有 Origin 时须同源。开发容器监听全部接口，拒绝与该开关同时使用。Web 会话不能用于 MCP，API Key 也不能替代 Web 会话。

登录后，首页和侧栏打开同一个[接入窗口](../apps/web/src/agents/AgentDialog.tsx)。MCP 关闭时只显示准备说明，窗口不会请求连接目录或生成密钥。启用后，[复制接入指令](../apps/web/src/agents/SetupInstructions.tsx)使用中英文文案、`GET /api/v1/agents` 返回的规范 MCP 地址和所选用途，不读取浏览器当前地址、文档或已有授权。HTTPS 的 OAuth 用途默认只读，也可按[对应范围](design/mcp.md#从远程-mcp-地址发起授权)申请新增或修订。用途与 API Key 表单相互独立。复制不会授权，授权页仍默认只读，最终权限由所有者批准并由服务端逐次校验。

| 入口 | 身份 | 行为 |
| --- | --- | --- |
| `GET /api/v1/agents` | 所有者 | 返回当前库连接列表与当前实例的 MCP 地址，不返回密钥或摘要 |
| `GET /api/v1/agents/:id/scope` | 所有者 | 按有效连接查看当前文档入口、显式例外和继承数量、独立资料权限、获准模板及已发布规则。已撤销或不存在的连接返回 404。OAuth 令牌可进一步限制操作 |
| `POST /api/v1/agents` | 所有者 | 指定 name、rootId 和 access。权限为 read、create、write 或独立的 suggest，缺省为 read。创建后返回一次完整的 apiKey |
| `POST /api/v1/agents/:id/rotate` | 所有者 | 仅 API Key 连接可替换密钥，连接 ID 不变，原密钥失效 |
| `POST /api/v1/agents/:id/revoke` | 所有者 | 删除有效凭据摘要，保留撤销时间、身份和历史署名 |
| `GET /mcp` | API Key 或 OAuth | 校验身份后返回 405 和 Allow: POST，不开启独立推送流 |
| `DELETE /mcp` | API Key 或 OAuth | 校验身份后返回 405 和 Allow: POST，无跨请求的 MCP 会话可供销毁 |
| `POST /mcp` | Bearer API Key 或 OAuth 访问令牌 | 官方 SDK 处理无状态 [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。拒绝查询参数，不以 Cookie 或客户端自报身份授权 |

每次生成 32 字节随机密钥，SQLite 仅存 SHA-256 摘要。每次调用重新获取有效连接。新建和修订在同一 SQLite 写事务中重新鉴权、检查范围与动作、处理请求重试并提交修订。原有 author_id 保留库所有者关联，agent_id 记录实际提交连接。前端通过服务端返回的署名区分用户与 Agent。

MCP 客户端通过认证后，`initialize` 响应的 `instructions` 直接包含[官方 Skill](#prism-规则与发布)的完整正文，不附带个人资料、文档、连接清单或自定义规则。即使用户从未发布规则，Agent 也能从初始化响应了解何时检索、怎样引用和如何按权限写回。是否将指引提供给模型、是否实际调用工具，仍取决于客户端和模型。

文档创建、修订和读取结果中的 url 指向本次修订，referencePath 可在 Prism 正文中引用。Web 的引用和历史详情返回 readingOrigin，复制链接使用该地址。读取段落时带上具体定位。资料的 snapshotPath 是站内快照路径，snapshotUrl 指向固定快照，原始 url 仍属于外部来源。常规阅读链接使用服务绑定的回环端口或部署者已配置的 HTTPS 源。v0.9.1 的本机 Web 容器可用 `PRISM_CONTAINER_WEB_PORT` 指定宿主机实际映射端口，Web 和导出据此生成回环阅读地址。服务监听与容器健康检查仍用内部端口，地址不取自请求头。根目录的 `pnpm dev` 为后端显式传入 `--vite`，本机阅读链接和自动导出使用固定的 Vite 地址 `http://127.0.0.1:5173`，MCP 和 OAuth 仍使用后端端口。两种模式的路径由 Web 和服务端共用的[路由函数](../packages/contracts/src/references.ts)生成。链接不含凭据，浏览器访问仍要登录，未获采纳的提交不返回正式链接。

启用 MCP 后，窗口重新获得焦点或标签页恢复可见时，Web 重新读取当前文档、路径和已加载的各页列表，保留手动折叠的分支。保存期间跳过自动刷新。网络故障时保留已显示的内容并提供重试。草稿不阻止其他文档刷新。若当前草稿的基准版落后，编辑器展示服务器版本、作者和本地草稿，等用户核对后再保存。若上次保存结果未知，仍允许原样重试同一请求，由服务端判断是否已提交。

| 工具 | 当前参数与行为 |
| --- | --- |
| `prism_list_roots` | 分页返回所有可见且无可见直属父页的入口，以及各自允许的操作，不返回隐藏上级信息 |
| `prism_list_children` | document_id，分页读取可见直属子页摘要及允许的操作，hasChildren 只统计可见子页 |
| `prism_list_skills` | 顶层 builtin 返回官方 Skill 的 skillId、name、description 和 version。items 与 nextCursor 只对当前连接获准的自定义规则分页。可选 cursor 和 limit |
| `prism_get_skill` | skill_id 传 prism 取官方指引，传自定义规则 ID 取已授权的发布版及可见的建议父页与模板。可选 version，规则可读但版本不符时返回 skill_changed 和 currentVersion |
| `prism_suggest_skill` | create 或 write 连接提交 skill_id、version、request_id 和 text，只能对获准的自定义规则当前发布版提出建议。官方 Skill 返回 unavailable |
| `prism_search` | 统一查询，query、kind、root_id、tag、property、related、mode、strict、limit、cursor 和 context_chars 均可省略。普通模式返回可见命中、总数、next、本机语义状态和适用时的近似匹配标记。可选上下文返回当页原文窗口和固定版本链接 |
| `prism_search_documents` | query，可选 root_id。默认搜索全部可见页面，指定入口时只沿可见的父子关系搜索。按授权范围匹配字面文本，返回当前修订与片段。正文命中时保留最多 50 个码点的上文，片段可从 180 个码点扩展至 250 个码点以容纳完整命中 |
| `prism_read_document` | document_id，可选 revision、anchor_id、max_chars、cursor。只读当前版，revision 与当前版不符先返回 revision_conflict，不加载历史。按全文或章节、段落读取，含属性、标签、附件、可读引文、确认状态和固定版 url。默认读取 8000 个 Unicode 码点，单次上限 32000。truncated 表示仍有下一个片段 |
| `prism_list_references` | document_id 和 kind，分别用 anchors、links 或 backlinks 分页取当前可见目录、出链或反链 |
| `prism_list_templates` | 分页列出当前连接获准读取的模板最新版 |
| `prism_get_template` | template_id，可选 version。只能取仍获准的最新版，不返回其他读者 |
| `prism_list_sources` | 按 query 搜索可见资料，或以 document_id 分页看关联和当前版本。连接的关联版本只基于可见列表 |
| `prism_read_source` | source_id，可指定 snapshot。按 max_chars 和 cursor 分段读取原文和快照依据。续页沿用原快照并核对当前可见信息和授权，snapshotUrl 可供所有者核对该版 |
| `prism_read_attachment` | attachment_id、offset 和可选 length，按块返回 Base64、摘要和下一偏移 |
| `prism_upload_attachment` | create 或 write 连接。按 upload_id、name、size、offset、base64 暂存一块，后续写入用 upload_ids 绑定 |
| `prism_collect_source` | 在有新增权的 document_id、document_version 下以 request_id 首次收录 |
| `prism_append_source` | 连接和资料均有修订权时，按 source_id、base_version、request_id 追加完整快照。可同时提交 remove_attachment_ids 和 upload_ids |
| `prism_link_source` | 可修订目标文档且可读资料时，按 base_revision、source_version 和 request_id 修改关联。重试重新鉴权后返回首次操作的 baseVersion 和 sourceVersion |
| `prism_create_document` | create 或 write 连接。request_id、parent_id、body，可选 title、tags、properties、template、upload_ids、citation。指定模板的 id 和 version 时可省略 body，使用初始正文和模板名称。省略标题时取去除首尾空白后的首行，推断时将制表符等控制字符替换为空格且保留原始正文，最多 80 个 Unicode 码点。未使用模板且正文全为空白时必须给出标题。父文档必须在范围内 |
| `prism_suggest_document` | 仅建议连接。request_id、document_id、base_revision 和 proposal。child 提供 title、body，paragraph 提供 anchor_id、body。成功返回 pending 与 submissionId，不返回正式链接 |
| `prism_update_document` | 仅 write 连接。request_id、document_id、base_revision、changes。支持追加 upload_ids、citation，按 remove_attachment_ids、remove_citation 移除或同次替换。remove_citation 除 index 和 expected 外须将读取时的 citationView 填入 view，防止重复引文因授权变化错位。也可改 title、tags、properties，用 body 的 op=append 追加 text 或 op=replace_paragraph 按 anchor_id 替换一个段落 |

新提交的 MCP 关联与解除请求把生效后的两项版号同事务写入重试记录。旧记录未存这两项版号，重放时仍返回当前可见版号。两者都不重复执行。Web 关联接口始终返回当前列表。

按文档列关联资料时，SQLite 一次查询全部可见的最新摘要，不读取快照正文。MCP 按原字段顺序从可见摘要计算关联版本后分页。`prism_read_document` 续读时从游标取得预期版号，显式传入不同版号返回 `invalid_input`。若文档已经更新，即使定位消失也会先返回 `revision_conflict`。

列表与搜索支持 limit、cursor，统一搜索返回 items 和 next，其他列表使用 nextCursor。越界与不存在返回相同的 unavailable。重复请求标识换内容返回 request_conflict，过期写入返回 revision_conflict。位置消失返回 anchor_missing。已知版号的读取先校验当前可见性，再核对版号，最后解析位置。源版号未变但可见正文、引文、确认状态、附件信息或关联文档等随分段返回的元数据改变时，旧游标返回 cursor_changed，应从头重新读取。按连接和令牌的操作上限开放工具。core 另行校验目标页的实际权限，可读但禁止相应写入时返回 forbidden。更完整的协议、版本定位和建议模式见[目标草案](design/mcp.md)。本机模式的 HTTP 入口不可直接对外发布。

## 隔离的 OAuth 授权流程

默认关闭 MCP。当前源码在 HTTPS 网关下显式开启远程 MCP 后，同时提供 OAuth 发现和[动态客户端注册（DCR）](https://www.rfc-editor.org/rfc/rfc7591.html)。公共客户端可从 `/mcp` 开始发现并注册，无需预登记或客户端密钥。本机回环 HTTP 模式只在[预登记客户端](OPERATIONS.md#持久库中的-agent-授权)后提供 OAuth，不开放动态注册。两种模式均兼容独立 API Key，也可预登记 1–16 个客户端。

注册只产生客户端标识。每次授权均须所有者登录 Web，核对回调并选择文档入口和操作范围。新授权不会继承其他连接的权限。授权码、授权流程的签名材料和浏览器交互保存在进程内，重启后不能继续。所有者 Web 会话独立管理。

| 入口 | 当前行为 |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` | 按 [MCP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)提供资源标识、授权服务器和 scope，401 的 Bearer 挑战指向这里 |
| `GET /.well-known/oauth-authorization-server` | 提供授权、换码、撤销端点和 PKCE 方法。远程 HTTPS 模式另返回指向 `/register` 的 `registration_endpoint` |
| `POST /register` | 仅远程 HTTPS MCP。接收公共客户端的 JSON 元数据，成功返回 201、服务端生成的 `client_id` 和已登记参数，不发放访问令牌 |
| `GET /auth` | 校验已登记的客户端、完整回调、资源和累计权限。授权服务器处理授权码流程，引导浏览器进入 `#oauth/<uid>` |
| `GET /api/v1/oauth/:uid` | 同源所有者会话和交互 Cookie 同时有效时返回申请信息。动态注册带 `dynamic: true`，授权页突出显示回调主机并提示核对身份 |
| `POST /api/v1/oauth/:uid` | 拒绝或确认一次授权。所有者选择入口和操作上限，不得超过申请值。仅返回继续授权的同源地址 |
| `GET /auth/:uid` | 授权服务器核对恢复流程的 Cookie，向本次申请中已匹配登记值的回调返回授权码或拒绝结果 |
| `POST /token` | 使用 [S256 PKCE](https://www.rfc-editor.org/rfc/rfc7636.html) 换码，或轮换刷新令牌。访问令牌为不透明 Bearer。交互 5 分钟，授权码 60 秒，访问令牌 10 分钟，刷新令牌和授权记录最长各 24 小时 |
| `POST /token/revocation` | 客户端撤销令牌，关联授权失效。重复使用已轮换的刷新令牌也会撤销该授权 |

[注册服务](../apps/server/src/oauth-registration.ts)仅接受公共客户端的授权码模式，可选刷新令牌。回调必须是独立主机名上的完整 HTTPS 地址。服务不支持客户端 ID 元数据文档（CIMD），不联网获取客户端元数据。详细限制和错误见[动态注册参数](design/mcp.md#动态注册参数)。

待批准注册只保存在进程内，有效期 30 分钟，每个服务进程最多保留 256 份。所有者批准后，注册参数随 Grant 写入现有 `oauth_records`。动态客户端按 HTTPS 服务源、客户端 ID、回调列表、刷新能力和注册范围隔离。重启后仅从仍有有效连接和未过期 Grant 的记录恢复与当前服务源匹配的注册。

授权服务器使用 [oidc-provider](https://github.com/panva/node-oidc-provider)。连接表保存客户端 ID 与绑定摘要，OAuth 连接不能换出 API Key。读取和写入都重新核对连接。资源端对[受众和令牌生命周期](https://www.rfc-editor.org/rfc/rfc9700.html)做检查，叠加实际获准的 scope 上限。Web 撤销后，已有访问令牌、后续换码和刷新都无法再取得知识权限。

[存储适配器](../apps/server/src/oauth-adapter.ts)只向 SQLite 写入 Grant、AccessToken 和 RefreshToken。令牌以摘要定位，保存必要字段及刷新令牌的消费时间。各组按服务源、客户端 ID 和回调地址隔离。每次查询都校验授权和令牌两层有效期。即使尚未物理清理，连接目录、文档和资料权限、模板和规则受众也排除持久 Grant 已全部到期的连接。旧版没有持久 Grant 的连接仍按原有撤销记录处理，单个访问令牌过期不会终止有效授权。刷新使用带消费条件的原子更新，重放会撤销同一授权。撤销连接在同一写事务中移除整组凭据，恢复副本清空全部授权记录。更改回调无法替代撤销。内存测试版仍随进程结束清空。

[OAuth 适配器](../apps/server/src/oauth-adapter.ts)将会话绑定到原访问令牌摘要、授权标识、账号、客户端与资源。每次 core 复核权限时重新检查两份持久记录的有效期、有效范围和连接状态。等待本机模型或 S3 后，若原令牌已被撤销、过期或不再具备原范围，不交付查询结果、附件字节或绑定成功凭据。刷新时只为新令牌选择较窄的范围，本身不撤销原有效令牌。已经发送给已配置服务的请求无法追回。

## 隔离 HTTPS 网关

源码服务支持显式配置的[同机 TLS 反向代理](OPERATIONS.md#https-代理的隔离验收)，实际测试两端都绑定 127.0.0.1。上游校验直连地址、代理凭据、固定 Host、单值协议与来源地址，拒绝重复及额外转发头。所有路径都必须经代理。网关模式会话 Cookie 必须带 Secure。仅 `PRISM_GATEWAY_MCP=1` 可在该模式挂载 MCP，不能与本机 MCP、内存测试账号或默认 Web 容器配置混用。网关模式下已登录会话用 `gatewayMcp` 标明接入可用。

[容器入口](../apps/server/src/main.ts)的网关模式要求 `PRISM_SERVER_CONTAINER=1`、`PRISM_CONTAINER_GATEWAY=1` 与完整的 HTTPS 源和代理凭据。监听地址固定为 127.0.0.1，配置不兼容时在打开库前拒绝启动。[容器探针](../apps/server/src/gateway-health.ts)经认证访问同一回环上游，不打印凭据。外部 HTTPS、匿名 MCP 拒绝和 OAuth 发现另由 `sh prism.sh doctor` 检查。

[Docker 部署配置器](../deploy/docker/configure.mjs)在隔离容器中生成 Compose 和网关私有文件。托管模式下 Caddy 和 Prism 共享网络命名空间，公网入口仅由 Caddy 提供，Prism 的 HTTP 端口不发布。Caddy 使用独立证书卷，无法读取知识库卷。已有反代模式使用 Linux 宿主网络，仍只允许从 127.0.0.1 携带正确代理凭据访问。网关卷与数据卷相互独立，完整数据备份不包含网关配置。自备证书仅挂载证书链和私钥。部署、换配置和回退见[Ubuntu 指南](DEPLOY-VERIFY.md)。

[独立 Compose 模板](DEPLOY-VERIFY.md#标准-docker-compose)直接使用已加载的本地镜像，默认项目为 `prism-docker`，与仓库构建和向导的项目分开。[本机模板](../deploy/docker/compose.yaml)只发布回环地址，`PRISM_WEB_PORT` 同时控制端口映射和阅读链接。[HTTPS 模板](../deploy/docker/compose.https.yaml)要求显式提供域名，初始化容器只读挂载配置器、禁用网络，仅向网关卷写入凭据和 Caddy 配置。Prism 和 Caddy 只读挂载该卷，Prism 独占资料卷，Caddy 独占证书卷。开启远程 MCP 仍需 `PRISM_GATEWAY_MCP=1`。

[统一安装器](../deploy/docker/install.sh)在打包时填入两种架构的归档和清单摘要。无参数时通过控制终端读取选择。新装的首屏保留部署方式 1–4，已有配置或待恢复标记时提供核对入口。两种首屏都能选 5，仅检查环境并退出。它与自动化参数 `--check` 共用 Linux 工具、本机 Docker 端点、服务端架构、Compose 能力和主目录检查，在校验安装包、读取配置内容、加锁或下载之前退出。

选择安装也会执行环境检查。向导在确认部署后获取安装锁，立即复核配置和恢复标记，再把参数交给同版本的 `prism.sh`。直接传入部署参数可跳过向导，仍须先加锁。`--non-interactive` 允许自动化任务使用默认值或复用已保存配置，禁用自动发码。

**首屏状态复核。** 向导在显示菜单前记录安装目录、配置及恢复标记的元数据，保留可用的亚秒时间戳。若文件刚变更或时间只有整秒精度，等待一秒再采样。首屏采样、自动复采、环境检查、验包前和取得部署摘要后的复核都与上一次取时比较，允许同秒。自动复采无法确认状态时仅提供重试、自检和退出。选定部署后发现变更或时钟回拨就停止。手动重试和只读自检各自重新取时，选 5 不读取配置内容。

向导和环境自检会核对 `date +%s` 及 `stat -c` 的设备号、inode、大小和时间字段。直接传部署参数或使用 `--non-interactive` 时，安装器只检查 `stat` 的链接数和权限字段，保留加锁、验包和管理脚本的检查。

**同版本旧包识别。** 原目录清单与当前构建不匹配时，安装器按内置的历史清单摘要识别旧包。支持的构建和对应操作见[部署指南的版本对照](DEPLOY-VERIFY.md#已装过-v091)。只有文件和架构也通过校验时，才显示原构建和[恢复提示](PLAN-0.9.1.md#归档配置后的恢复提示)。安装器随后停止，不覆盖旧包或执行其脚本。仅凭 `REVISION` 不足以确认来源。[归档待提交配置后](DEPLOY-VERIFY.md#归档后继续恢复)，可用原目录的管理脚本和新的完整参数恢复。继续使用向导需要与该目录配套的安装器。

**卷状态判断。** 向导和管理脚本都先检查 Docker 列卷是否成功。只有卷名匹配明确返回未找到时才按无卷处理。匹配工具执行出错时停止，不移动待提交配置、不取消恢复。

**建卷前中断。** 若 `.compose.pending` 已存在但数据卷尚未创建，当前管理脚本复用原路由标识，按重试参数在只读模式下重新生成配置。整份配置比对通过后才允许写网关、创建持久卷和发布配置。仅在确认无数据卷、无正式配置时，`archive-pending` 可单独归档待提交配置，保留原快照绑定。若卷已创建，仍需核对卷归属，再接续原配置。

向导启动服务时禁止管理脚本自动发码。入口检查通过后，向导按所有者状态调用 `setup` 命令，将一次性码直接显示在终端。已有配置时需要确认才重新发码。向导在关键操作前比对配置文件摘要和恢复标记，重发前重新运行 `doctor` 并核对会话响应。安装器与管理脚本各自持锁，部署者应避免并行更改配置。首次身份创建仍由 Web 完成。

v0.9.1 的安装目录是 `$HOME/prism-v0.9.1`，Compose 项目名是 `prism-v0-9-1`。[管理脚本](../deploy/docker/prism.sh)显式创建带安装账号和目录摘要标签的外部卷。标签用于避免误用同名卷。反代配置包含独立于凭据的公开标识，诊断比对当前容器健康状态、镜像和 HTTPS 响应标识。重新配置后需同步反代。

[从 v0.9.0 或旧验证包迁移](DEPLOY-VERIFY.md#从旧版本迁移)时，先在旧实例备份，再在新版本首次安装时用向导或 `--restore` 恢复到独立卷。卷外备份须重新演练。恢复先登记意图并核验临时副本，再在同一数据卷中完成恢复和目录改名。安装脚本在演练成功后、创建正式数据卷前记录该副本的摘要，防止重试时误选其他数据。手动恢复和离线升级在产生当前 Schema 的可用实例前检查服务必需的数据库对象。若发布后未收到回执，只允许用匹配的快照摘要复核现有实例，不重写已落盘的内容。

[数据库维护模块](../packages/database/src/maintenance.ts)在写入快照前以 `0600` 独占创建空文件。恢复时只对新复制的数据库文件校正权限，确认副本可用后才发布为 `prism.db`。原始快照保持不变。

[本次修订](PLAN-0.9.1.md#重发版复审)使用已保存的配置及 Docker 卷清单确认安装状态。核验当前 Schema 的副本时，根据迁移结果比对 Prism 表的列结构，检查所有者和资料库的对应关系、模板版本连续性和请求回执格式。手动诊断备份仍可保存这些异常的原始状态。恢复目标、临时目录和备份目录不得位于已有快照内。

按来源 IP 计，动态注册端点每分钟单独限 12 次，其余授权与发现端点每分钟共 90 次，MCP 协议接口每分钟 120 次。Fastify 请求体默认上限 1 MiB，动态注册 8 KiB，授权确认 4 KiB，令牌表单按授权组件限制为 56 KiB。服务关闭请求日志，返回通用错误。外部代理的日志和数据保留仍须由部署者独立核查。代理假设参照 [RFC 9700 第 4.13 节](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.13)。公网部署与真实跨厂商验收见[接入计划](PLAN-0.2.0.md)。
