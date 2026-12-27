# Prism 服务版当前架构

本文记录 `main` 已实现的功能。服务版已通过 [0.9.0 本机协作验证](PLAN-0.9.0.md)，[1.0.0 稳定交付评估](PLAN-1.0.0.md)仍待真实跨厂商交接。服务版尚未正式发布，`/health` 和 MCP 初始化返回的工程版本为 [`0.1.0`](../apps/server/package.json)。

目标架构见[服务版设计](design/server-architecture.md)，各里程碑的验收记录见[路线图](ROADMAP.md)。

```text
浏览器 → Vite 开发代理或 Fastify 静态资源
       → /api/v1/documents → Documents 与 DocumentTree → SQLite 文档、修订、引用和授权
       → /api/v1/sources、/api/v1/uploads、/api/v1/attachments → Sources、Attachments → SQLite、本机文件及可选 S3
       → /api/v1/search → Search → SQLite FTS5 与显式配置的本机向量服务
       → /api/v1/trash → Trash 与 DocumentTree → SQLite 回收批次
       → /api/v1/skills → Skills → SQLite 草稿、发布、连接名单与建议
       → /api/v1/templates → Templates → SQLite 模板与按连接授权
       → /api/v1/auth/* → OwnerAuth → SQLite 所有者与会话
       → /api/v1/agents → Agents → SQLite 连接与授权范围
       → /api/v1/oauth/:uid → 所有者确认 → 授权服务器与 Agents
后台导出线程 → Markdown 投影 → 私有目录与 SQLite 导出记录
部署终端 → owner.js → OwnerAuth
服务检查 → GET /health → PrismService → SQLite 迁移版本检查
隔离测试 → MCP 资源探针 → PrismService
Agent → /mcp → API Key 或 OAuth 访问令牌 → Agents → Documents
```

- apps/web 使用 React、TypeScript、Vite 8、Tailwind CSS 4 和 i18next。通过 `@tailwindcss/vite` 构建样式，扫描范围和主题变量在 [globals.css](../apps/web/src/styles/globals.css) 中配置。登录后直接显示知识库，空库提供新建文档入口。页面可见时每 30 秒检查服务，恢复可见和手动重试时也会检查。只在异常时显示提示和重试入口。
- apps/server 用 Fastify 启动。普通进程绑定 127.0.0.1，开发容器在自身网络中监听，Compose 只向宿主机回环地址发布。Web 仅从 apps/web/dist 提供主页、图标和构建后的 JS/CSS。不得把数据卷作为静态根目录。
- `GET /health` 成功返回 200，存储未就绪时返回 503。响应含 service、version 和 status，无数据路径、账户或凭据。数据库无法安全初始化时进程启动失败，不开放端口。
- 只有本次以独占方式创建的磁盘文件才允许初始化空结构。若已有 `prism.db` 为空，或缺少主库却有备份标记、恢复中间文件、SQLite 伴随文件、附件或备份目录，启动和所有者初始化都会停止。参见[首次启动与旧版本](OPERATIONS.md#首次启动与旧版本)。
- 默认运行时和容器使用 Node 26 LTS。packages/database 使用内置的 `node:sqlite`，优先使用 Node 26.11 起提供的 `Database`，兼容 Node 24 的 `DatabaseSync`。数据库名为 prism.db，系统标记为 PRSM。Schema 1 创建迁移记录，Schema 2 增加 users、owner_code 与 web_sessions。Schema 3 增加知识库、文档与修订。Schema 4 增加 Agent 连接及修订署名。Schema 5 增加 OAuth 客户端标识，旧连接保留原密钥摘要。Schema 6 增加 OAuth 授权与令牌记录。Schema 7 增加文档恢复来源和原因。Schema 8 增加逐页授权、树版本和变更请求记录。Schema 9 为每次修订保存章节、段落和出链。Schema 10 保存模板各版、按版的连接名单和文档修订的属性、标签与模板来源。Schema 11 增加资料快照、独立授权、引文、附件与子树回收批次。Schema 12 增加全文投影、FTS5 与本机向量缓存。Schema 13 增加规则历史、发布授权和 Agent 建议。Schema 14 增加附件后端指纹、导出代际和上一完整文件清单。Schema 15 增加建议连接、待审记录与修订确认。新实例从空库初始化。遇到早期服务库，启动会提示显式升级。升级命令先生成已验证副本再在事务内升级。启用 WAL 和外键。拒绝桌面版 data.db 所在目录、符号链接目标、已有的其他格式或高版本库。不会读取桌面凭据或走旧库升级流程。
- packages/mcp 使用官方 TypeScript SDK 和 Node 适配器。测试进程显式挂载资源探针，验证初始化和读取服务状态。默认关闭文档工具，启用[本机 Agent 接入](#本机-agent-接入)也不会开启健康探针。
- 测试用临时目录，模拟失败时不记录原始异常或路径。关闭 Fastify 时释放数据库。提供终端备份和独立恢复。定时备份尚未交付。自动导出和本机向量化默认关闭，支持部署者显式配置。公网接入尚未验收。

## 本机所有者与会话

部署者通过[终端命令](../README.md#首次登录与恢复访问)签发一次性码。初始化和恢复各有指定用途，仅最新一枚可用，10 分钟过期。常规服务没有发码接口、预设账户或公开注册。所有者 ID 在服务端生成，部分唯一索引限制一个所有者，改密保留 ID。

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
| `GET /api/v1/documents/:id` | 取得当前修订的标题、Markdown、稳定 ID、父 ID、作者、版号和毫秒时间戳 |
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
- Web 目录加载更多时，如果末项已被移走或回收导致游标失效，会从第一页重新读取需要显示的批次一次。若父页也已不可用，保留重试入口。
- Web 默认可视化编辑，也可切换到 Markdown 源码或独立预览。草稿保留在当前标签页内存，切换页面、保存失败和版本冲突均可继续编辑。刷新或关闭页面时提示未保存修改，确认退出或会话到期清除工作区。不得将草稿当作持久化备份。
- 修订历史和内容恢复仅供所有者使用。Web 固定链接使用 `#doc/<id>/revisions/<version>`。比较使用有界逐行差异，包括原始换行符。长文改为独立翻页查看两版源码。当前文档有草稿时禁止从历史页直接恢复。预览后若当前版已变，需重新核对再确认。
- 恢复在写事务中检查重试和基准版号，复制来源标题、正文、元数据、锚点和出链。当前所有者署名，来源和原因与新增修订一起提交。文档 ID、位置、授权和中间修订不变。备份和恢复时核验来源。Agent 只能读取当前内容，工具不返回恢复原因或历史列表。
- [升级、备份与恢复](OPERATIONS.md)使用 SQLite 一致快照，包含已提交的 WAL 记录。恢复先在父目录独占目标名称，再创建目标和目录内的恢复标记。核验摘要和数据库后，在恢复副本中撤销旧连接与会话后才提供服务库。最终通过同目录硬链接发布，目标已存在则拒绝覆盖。原库授权不变，需另行撤销。附件维护、导出、所有者恢复访问均只打开已有库。

## Markdown 编辑

可视化编辑器失焦后用当前草稿重新解析，保留普通文本节点供浏览器撤销。若一次输入拆成多个 Markdown 节点，只重建被拆分的编辑片段，避免旧的重做操作重复插入。插入文档链接时，编辑器会比较选区外链接与图片的源码位置、类型、目标和标题，按首个有效定义解析引用式链接。同名定义导致其他引用改向时保留原草稿。

文档源码、资料、模板和规则共用[文本框选区处理](../apps/web/src/hooks/useSourceText.ts)。对含 CR 或 CRLF 的文本，按输入框在内存中暂存最近的局部修改。浏览器撤销或重做时，只有还原原始换行后的显示文本与浏览器结果一致才采用该记录。多次修改的显示文本相同时优先匹配浏览器恢复的选区。重新挂载输入框或超出暂存范围后，无法匹配的操作按当前文本差异处理。

- [共享解析包](../packages/markdown/src/parse.ts)使用 unified、remark-parse 和 remark-gfm 解析 GFM，以原始 UTF-16 位置标记候选章节、段落和内部链接。顶层标题开始一个章节，遇到下一个同级或更高层标题时结束。[定位规则](../packages/markdown/src/anchors.ts)优先匹配唯一的原始标题或段落。仅在相邻边界明确时保留孤立修改的 ID。原文完全未变时沿用所有定位，包括重复段落。正文改动后，对重复、拆分、合并或定位不明的片段使用新 ID，旧链接提示位置缺失。
- [可视化正文](../apps/web/src/documents/VisualEditor.tsx)直接显示标题、段落、强调、列表、任务项和表格。可编辑的文本以 Markdown 源区间为单位。加粗、斜体、删除线、行内代码和二级标题工具作用于单个文本段中的选区。代码、原始 HTML 及不能准确映射的片段可切换到对应源码。图片不自动请求，原始 HTML 不执行。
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

- 部署者显式启用后，[工作线程](../apps/server/src/export-service.ts)通过单独的数据库连接读取同一所有者的最新内容。[Markdown 生成器](../packages/core/src/markdown-export.ts)重写真实的内部链接和定位，递归保留固定历史依据，排除回收站。派生副本只用已验证的本机文件，不执行 Markdown，不抓取外链。
- [文件发布](../apps/server/src/export-files.ts)在独立目录暂存并核验变化的内容。在写锁内重新检查代际，替换或移走旧清单中校验值未变的文件，并更新清单。失败时逐文件尝试回退。发布和清理时核对文件身份，清理移走的原件前再复核内容。若外部编辑器在替换过程中改写旧原件，保留发生冲突的副本并报告冲突。SQLite 写入与多文件改名不具备跨文件系统原子性。服务启动或重试不会自动删除未知暂存目录。
- [显式迁移](../packages/core/src/delivery.ts)遍历所有历史绑定摘要。[S3 适配器](../apps/server/src/s3.ts)只使用已配置的源和凭据文件，按内容摘要条件写入并回读，不自动删除旧副本。权限检查先于下载，对象等待后再核对当前会话或连接。MCP 允许短时间复用一个已核验对象的后续块，每块重新授权。凭据不进入 SQLite、导出和 API。恢复只使用本机备份副本，重置存储目标与导出记录。配置和重试见[运维说明](OPERATIONS.md#切换附件存储)。

## Prism 规则与发布

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/skills` | 按 after 和 limit 分页查看所有者的最新记录，默认 30 条 |
| `GET /api/v1/skills/agents` | 当前可选的活动连接 |
| `GET /api/v1/skills/:id` | 按可选 version 查看指定记录、历史摘要和只读建议 |
| `POST /api/v1/skills` | 以 baseVersion 0 和 requestId 新建草稿或由所有者直接批准发布 |
| `PATCH /api/v1/skills/:id` | 核对 baseVersion 和 requestId，保存草稿、发布、停用或回滚 |
| `GET /api/v1/skills/:id/export` | 按当前 release 下载静态 SKILL.md，旧发布版返回 409，已停用返回 404 |

- [Skills](../packages/core/src/skills.ts) 只处理 Prism 的使用规则。所有者操作产生连续 version。只有 publish、rollback 增加对外的 release。publishedVersion 是当前生效的所有者记录，草稿保留此前指针，停用时清空。发布与回滚都要提交非空的显式连接名单，回滚从曾经发布的记录复制正文，不恢复原授权。
- 连接只能查看有效的获准发布版，无权或已停用时拒绝读取，不返回版本提示。公开目录没有草稿、接收者与建议。父文档和模板按当前权限单独过滤。建议按提交时的发布版和连接保存，不能自动写入规则。
- 导出包含规范名称、用途、规则 ID、发布版和正文，省略连接、结构化目标和建议，屏蔽内部文档与资料路由。文件需在外部客户端单独安装和更新。Prism 不安装客户端 Hooks，不运行外部 Agent。验证路径见[客户端适配](design/skills.md#一份规则如何到达多个客户端)。

## 全文与关联检索

多词检索按完整字段打分排序。选择展示片段时，优先匹配完整短语，再比较实际片段中覆盖的查询词数。正文摘要最多取 250 个 Unicode 码点，必要时前置省略号。命中章节标题或代码块时不附带其他段落的定位。语义命中的行按原文区间匹配段落，可定位列表、引用块和多行段落中的续行。向量缓存按查询向量维度区分，兼容旧键中维度相同的条目。

| HTTP | 行为 |
| --- | --- |
| `POST /api/v1/search` | 所有者查询当前文档与资料。请求体使用 [SearchRequest](../packages/contracts/src/search.ts)，默认每页 20 条，最多 50 条，允许空条件浏览 |

- Web 和 MCP 的 prism_search 共用 [Search](../packages/core/src/search.ts)。先计算该连接可见的在用文档与独立资料 ID，再做关系过滤和 FTS5 召回。rootId、tag、property 只用于文档。属性名与值按规范化后的精确值匹配，未填写、未验证、不适用与没有该属性分别处理。related 查文档的出入链接、当前关联和引用的资料，或由资料回查使用它的文档。关系的两端都要有权限。
- [SQLite 投影](../packages/database/src/search.ts)先遮盖内部目标，再按 NFKC 和小写将每个 Unicode 码点编码为独立 token。空白分词后的短语全部命中才入选。标题、Markdown、标签、属性和资料标题、出处、作者、发布时间、正文参与检索。按授权后的局部字段和文字匹配度重排，无全库词频。结果保留版本、片段和可用的段落定位。路径遇到不可见的祖先即停止。游标绑定查询条件、库、访问者和排序后的完整可见命中。单纯语义状态变化不打断翻页，命中或顺序改变返回 cursor_changed。
- [语义检索](../packages/core/src/semantic.ts)默认关闭。非空查询选择 hybrid 且有本机配置时，按标题和分行正文片段计算余弦相似度，取每个对象最相关的片段，阈值 0.65。每次模型等待前后重新核对会话或原令牌及连接身份，并检查树版本、资料版本和内容更新代际。任何计数变化都重新计算可见结果并核对，未变时复用本次请求已经加载的正文。缓存用内容摘要识别片段，不把迟到向量绑定到新修订。翻页重新计算查询向量，仅使用已有内容向量。只有新查询才补齐未索引片段。文本优先，混合检索的 semantic 状态区分 off、disabled、partial、ready 和 unavailable。模型故障回退离线结果。部署与重建见[运维说明](OPERATIONS.md#检索和本机向量化)。

## 子树回收站

只有所有者可用。普通文档查询使用 live_documents 视图隐藏整个回收批次，历史、附件、修订索引和授权记录留存。仅移入回收站不影响其他入口和独立资料权限。连接管理仍可撤销原入口位于回收站的连接，撤销后该连接的全部访问失效。批次分开冻结，先移入回收站的子树不会被后来移入的父树带回。

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/trash` | 按回收时间列出批次根、原父节点、修订号和文档数量 |
| `GET /api/v1/documents/:id/trash/preview` | operation 为 trash 或 restore。预览文档、当前附件数量、关联和引用的资料及受影响的连接 |
| `POST /api/v1/documents/:id/trash` | 提交 operation、requestId、baseVersion、treeVersion、sourceVersion 和 previewToken。返回批次根 ID 和操作 |

恢复预览会在立即写事务内模拟恢复，计算当下实际权限后整体回滚。确认时重新计算，核对预览签名、所有后代版号及树和资料版本。父页仍在回收站时返回 409 parent_trashed。恢复到原位置，按当前父页权限、已有例外和有效连接上限重新计算访问。转移、版本变化与重试记录原子提交。无永久删除接口。

## 独立资料、引文和本机附件

Schema 11 保存资料、只追加的快照、独立授权、文档关联、固定引文和附件绑定。资料和文档共用所有者会话，连接只经 MCP 访问。所有写入都由服务端确定身份。收录、改权和关联在写锁内重新验证权限并以请求标识和内容摘要去重。

| HTTP | 行为 |
| --- | --- |
| `GET /api/v1/sources` | 按 query 搜索可见最新版的标题、链接、作者、发布时间和原文。after 按资料 ID 翻页，limit 默认 30，上限 100 |
| `POST /api/v1/sources` | baseVersion 为 0，可携带 documentId 和 documentVersion 指定首次收录位置。重复时返回可见原资料 ID，不改关联或授权 |
| `GET /api/v1/sources/:id` | 按可选 version 回查快照、附件和当前可见关联文档 |
| `POST /api/v1/sources/:id/snapshots` | 校验 baseVersion 并保存完整新快照，沿用旧附件，允许追加 |
| `GET /api/v1/sources/:id/permissions` | 列出活动连接的访问上限和独立授权 |
| `POST /api/v1/sources/:id/permissions` | 用 baseVersion 和 sourceVersion 检查快照和授权状态，按连接修改或撤销访问 |
| `GET /api/v1/documents/:id/sources` | 当前关联资料、文档基准版与关联版本 |
| `POST /api/v1/documents/:id/sources` | 按文档和关联版本挂载或解除，不改正文、历史引文和资料权限 |
| `GET /api/v1/uploads` | 单文件和分块上限（字节） |
| `POST /api/v1/uploads/:id` | name、size、offset 和 application/octet-stream，顺序分块上传，重复块须内容相同 |
| `GET /api/v1/attachments/:id` | 按逻辑 ID 核验可读性与完整性，以二进制附件下载，禁止内联执行 |

- 收录需标题和至少一项依据（HTTP(S) 链接、正文或文件）。服务不抓取链接。查重先过滤权限，再比对去片段的规范链接，缺链接时按去首尾空白的原文和作者，再缺原文时按每版所有绑定文件排序后的摘要列表，保留相同摘要的出现次数。纯附件查重按可见快照的实际绑定核对，兼容旧版仅记录新增文件摘要的快照，无需改写历史。追加快照必须明确指定已有资料和基准版本。原样重试返回首次结果。
- 独立收录初始私有。从文档首次收录复制当时有效授权一次。后续资料读取独立检查，文档移动、挂载和解除均不扩权。收紧文档权限时展示跟随该设置的分支上仍有独立权限的关联或引用资料，可选 syncSourceIds，按 sourceVersion 防止过期确认，只能降低同一连接的权限。
- 文档创建或修订可用 uploadIds 绑定附件，用 citation 追加一条带 sourceId、snapshot、locator 的引文，可选 quote 必须逐字出现在可读快照。备份和恢复逐条核对各版引文与所引用快照的原文。后续修订继承全套引文与文件，恢复从指定历史版复制。读取按资料权限隐藏整条引文，不能访问的资料不参与搜索、关联计数或反向列表。Agent 无权通过文件 ID 读取已经不在当前文档上的历史附件。
- Web 上传等待 S3 写入并回读后，标记可绑定前重新校验原会话。会话失效返回 401。重新登录后可重试同一上传，已发出的存储请求无法撤回。
- 默认每个附件 64 MiB，按 PRISM_MAX_ATTACHMENT_BYTES 调整。单块不超过 512 KiB，单版至多 16 个文件、100 条引文。上传标识限当前进程和提交者，一小时未活动失效。绑定或重复收录事务提交后释放在传名额，分块重试使用独立、有界的回执缓存。详见[上传配额](OPERATIONS.md#资料与附件)。完整文件按 SHA-256 存储在 attachments 目录，逻辑绑定随快照或修订提交。保留历史，不自动删除已完成的对象。备份恢复校验全部历史绑定文件。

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

新连接的初始入口写入显式规则。只读和仅建议连接初始为 read，新增或修订连接初始为 write。Schema 8 迁移对未撤销的旧连接应用同一规则，其他页面默认继承。`rootId` 仅标识初始授权页。权限管理和移动接口由所有者使用，即使暂时关闭 MCP 也需检查未撤销的授权。

- [core 文档树](../packages/core/src/tree.ts)从上到下计算实际权限。最近的显式规则优先，继承没有来源时无权。write 受连接和当前 OAuth 令牌范围限制。显式 none 阻断上级授权，后代仍可另行授权。权限和移动不产生正文修订，也不会改变固定版本的正文。
- 每次 Agent 操作只先读同库的 ID、父子关系及该连接规则，筛出可见 ID，再取标题、正文和搜索片段。当前实现按库内文档总数线性计算可见范围。可见父页才能成为导航上级。目录、hasChildren、游标、写入和请求重放按当前授权判断。与[逐次鉴权原则](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html#validate-the-permissions-on-every-request)一致。
- 文档新增、移动、连接新增或撤销、显式规则变化会递增库内树版本。移动预览统计当前文档附件和去重后的独立资料，按受影响连接展示文件名、关联或引用关系及独立资料权限。
- 提交移动时复核库、目标、树版本和预览结果。另逐页核对版号与资料关联，逐份核对相关资料的快照版号和全部有效授权，即使文档或连接未列入变更清单也会核对。其他资料单独更新不影响本次预览。进程重启后未提交的预览失效。预览过期返回 409 stale_preview，缺少必要的扩大确认返回 400。位置变化、树版本、请求结果在同一事务提交。已提交请求可原样重试，跨操作复用标识返回 409 request_reused。

## 本机 Agent 接入

`PRISM_LOCAL_MCP=1` 显式启用本机入口。常规启动默认不挂载管理和协议路由。只允许回环来源和本机 Host，有 Origin 时须同源。开发容器监听全部接口，拒绝与该开关同时使用。Web 会话不能用于 MCP，API Key 也不能替代 Web 会话。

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

认证后的 MCP 初始化响应通过 instructions 介绍按任务发现规则、查重、讨论时不写入、写后回读和冲突核对。引导不含正文、连接清单或私有规则。工具是否实际被调用仍由客户端决定。

文档创建、修订和读取结果中的 url 指向本次修订，referencePath 可在 Prism 正文中引用。Web 的引用和历史详情返回 readingOrigin，复制链接使用该地址。读取段落时带上具体定位。资料的 snapshotPath 是站内快照路径，snapshotUrl 指向固定快照，原始 url 仍属于外部来源。常规阅读链接使用服务绑定的回环端口或部署者已配置的 HTTPS 源。根目录的 `pnpm dev` 为后端显式传入 `--vite`，本机阅读链接和自动导出使用固定的 Vite 地址 `http://127.0.0.1:5173`，MCP 和 OAuth 仍使用后端端口。两种模式的路径由 Web 和服务端共用的[路由函数](../packages/contracts/src/references.ts)生成。链接不含凭据，浏览器访问仍要登录，未获采纳的提交不返回正式链接。

启用 MCP 后，窗口重新获得焦点或标签页恢复可见时，Web 重新读取当前文档、路径和已加载的各页列表，保留手动折叠的分支。保存期间跳过自动刷新。网络故障时保留已显示的内容并提供重试。草稿不阻止其他文档刷新。若当前草稿的基准版落后，编辑器展示服务器版本、作者和本地草稿，等用户核对后再保存。若上次保存结果未知，仍允许原样重试同一请求，由服务端判断是否已提交。

| 工具 | 当前参数与行为 |
| --- | --- |
| `prism_list_roots` | 分页返回所有可见且无可见直属父页的入口，以及各自允许的操作，不返回隐藏上级信息 |
| `prism_list_children` | document_id，分页读取可见直属子页摘要及允许的操作，hasChildren 只统计可见子页 |
| `prism_list_skills` | 分页列出本连接可见的 Skill ID、名称、用途与发布版本。可选 cursor 和 limit |
| `prism_get_skill` | skill_id，可选 version。当前获准但版本不符返回 skill_changed 和 currentVersion，否则按现行权限过滤建议父页与模板 |
| `prism_suggest_skill` | create 或 write 连接提交 skill_id、version、request_id 和 text。版本及权限均需有效，只提交建议 |
| `prism_search` | 统一查询，query、kind、root_id、tag、property、related、mode、limit 和 cursor 均可省略，返回可见命中、总数、next 与本机语义状态 |
| `prism_search_documents` | query，可选 root_id。默认搜索全部可见页面，指定入口时只沿可见的父子关系搜索。按授权范围匹配字面文本，返回当前修订与片段。正文命中时保留最多 50 个码点的上文，片段可从 180 个码点扩展至 250 个码点以容纳完整命中 |
| `prism_read_document` | document_id，可选 revision、anchor_id、max_chars、cursor。只读当前版，revision 与当前版不符先返回 revision_conflict，不加载历史。按全文或章节、段落读取，含属性、标签、附件、可读引文、确认状态和固定版 url。默认读取 8000 个 Unicode 码点，单次上限 32000。truncated 表示仍有下一个片段 |
| `prism_list_references` | document_id 和 kind，分别用 anchors、links 或 backlinks 分页取当前可见目录、出链或反链 |
| `prism_list_templates` | 分页列出当前连接获准读取的模板最新版 |
| `prism_get_template` | template_id，可选 version。只能取仍获准的最新版，不返回其他读者 |
| `prism_list_sources` | 按 query 搜索可见资料，或以 document_id 分页看关联和当前版本。连接的关联版本只基于可见列表 |
| `prism_read_source` | source_id，可指定 snapshot。按 max_chars 和 cursor 分段读取原文和快照依据，snapshotUrl 可供所有者核对该版 |
| `prism_read_attachment` | attachment_id、offset 和可选 length，按块返回 Base64、摘要和下一偏移 |
| `prism_upload_attachment` | create 或 write 连接。按 upload_id、name、size、offset、base64 暂存一块，后续写入用 upload_ids 绑定 |
| `prism_collect_source` | 在有新增权的 document_id、document_version 下以 request_id 首次收录 |
| `prism_append_source` | 连接和资料均有修订权时，按 source_id、base_version、request_id 追加完整快照 |
| `prism_link_source` | 可修订目标文档且可读资料时，按 base_revision、source_version 和 request_id 修改关联。重试重新鉴权后返回首次操作的 baseVersion 和 sourceVersion |
| `prism_create_document` | create 或 write 连接。request_id、parent_id、body，可选 title、tags、properties、template、upload_ids、citation。指定模板的 id 和 version 时可省略 body，使用初始正文和模板名称。省略标题时取去除首尾空白后的首行，推断时将制表符等控制字符替换为空格且保留原始正文，最多 80 个 Unicode 码点。未使用模板且正文全为空白时必须给出标题。父文档必须在范围内 |
| `prism_suggest_document` | 仅建议连接。request_id、document_id、base_revision 和 proposal。child 提供 title、body，paragraph 提供 anchor_id、body。成功返回 pending 与 submissionId，不返回正式链接 |
| `prism_update_document` | 仅 write 连接。request_id、document_id、base_revision、changes。支持追加 upload_ids、citation，改 title、tags、properties，用 body 的 op=append 追加 text 或 op=replace_paragraph 按 anchor_id 替换一个段落 |

新提交的 MCP 关联与解除请求把生效后的两项版号同事务写入重试记录。旧记录未存这两项版号，重放时仍返回当前可见版号。两者都不重复执行。Web 关联接口始终返回当前列表。

按文档列关联资料时，SQLite 一次查询全部可见的最新摘要，不读取快照正文。MCP 按原字段顺序从可见摘要计算关联版本后分页。`prism_read_document` 续读时从游标取得预期版号，显式传入不同版号返回 `invalid_input`。若文档已经更新，即使定位消失也会先返回 `revision_conflict`。

列表与搜索支持 limit、cursor，统一搜索返回 items 和 next，其他列表使用 nextCursor。越界与不存在返回相同的 unavailable。重复请求标识换内容返回 request_conflict，过期写入返回 revision_conflict。位置消失返回 anchor_missing。已知版号的读取先校验当前可见性，再核对版号，最后解析位置。源版号未变但可见正文、引文、确认状态、附件信息或关联文档等随分段返回的元数据改变时，旧游标返回 cursor_changed，应从头重新读取。按连接和令牌的操作上限开放工具。core 另行校验目标页的实际权限，可读但禁止相应写入时返回 forbidden。更完整的协议、版本定位和建议模式见[目标草案](design/mcp.md)。本机实例不得作为公网服务。

## 隔离的 OAuth 授权流程

开启 MCP 且[预登记客户端](PLAN-0.2.0.md#本机-oauth-演练)时挂载。支持 1–16 个公共客户端，不自动联网发现客户端，不开放动态注册。每次授权都要由所有者重新确认。授权码、授权流程的签名材料和浏览器交互保存在进程内，重启后不能继续。所有者 Web 会话独立管理。

| 入口 | 当前行为 |
| --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` | 按 [MCP 授权规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)提供资源标识、授权服务器和 scope，401 的 Bearer 挑战指向这里 |
| `GET /.well-known/oauth-authorization-server` | 提供预登记客户端可用的授权、换码、撤销端点和 PKCE 方法。本机地址由实际监听端口确定，代理模式使用配置的 HTTPS 源 |
| `GET /auth` | 校验已登记的客户端、完整回调、资源和累计权限。授权服务器处理授权码流程，引导浏览器进入 `#oauth/<uid>` |
| `GET /api/v1/oauth/:uid` | 同源所有者会话和交互 Cookie 同时有效时返回申请信息 |
| `POST /api/v1/oauth/:uid` | 拒绝或确认一次授权。所有者选择入口和操作上限，不得超过申请值。仅返回继续授权的同源地址 |
| `GET /auth/:uid` | 授权服务器核对恢复流程的 Cookie，向预登记的回调返回授权码或拒绝结果 |
| `POST /token` | 使用 S256 PKCE 换码，或轮换刷新令牌。访问令牌为不透明 Bearer。交互 5 分钟，授权码 60 秒，访问令牌 10 分钟，刷新令牌和授权记录最长各 24 小时 |
| `POST /token/revocation` | 客户端撤销令牌，关联授权失效。重复使用已轮换的刷新令牌也会撤销该授权 |

授权服务器使用 [oidc-provider](https://github.com/panva/node-oidc-provider)。连接表保存客户端 ID 与绑定摘要，OAuth 连接不能换出 API Key。读取和写入都重新核对连接。资源端对[受众和令牌生命周期](https://www.rfc-editor.org/rfc/rfc9700.html)做检查，叠加实际获准的 scope 上限。Web 撤销后，已有访问令牌、后续换码和刷新都无法再取得知识权限。

[存储适配器](../apps/server/src/oauth-adapter.ts)只向 SQLite 写入 Grant、AccessToken 和 RefreshToken。令牌以摘要定位，保存必要字段及刷新令牌的消费时间。各组按服务源、客户端 ID 和回调地址隔离。每次查询都校验授权和令牌两层有效期。即使尚未物理清理，连接目录、文档和资料权限、模板和规则受众也排除持久 Grant 已全部到期的连接。旧版没有持久 Grant 的连接仍按原有撤销记录处理，单个访问令牌过期不会终止有效授权。刷新使用带消费条件的原子更新，重放会撤销同一授权。撤销连接在同一写事务中移除整组凭据，恢复副本清空全部授权记录。更改回调无法替代撤销。内存测试版仍随进程结束清空。

[OAuth 适配器](../apps/server/src/oauth-adapter.ts)将会话绑定到原访问令牌摘要、授权标识、账号、客户端与资源。每次 core 复核权限时重新检查两份持久记录的有效期、有效范围和连接状态。等待本机模型或 S3 后，若原令牌已被撤销、过期或不再具备原范围，不交付查询结果、附件字节或绑定成功凭据。刷新时只为新令牌选择较窄的范围，本身不撤销原有效令牌。已经发送给已配置服务的请求无法追回。

## 隔离 HTTPS 网关

源码服务支持显式配置的[同机 TLS 反向代理](OPERATIONS.md#https-代理的隔离验收)，实际测试两端都绑定 127.0.0.1。上游校验直连地址、代理凭据、固定 Host、单值协议与来源地址，拒绝重复及额外转发头。所有路径都必须经代理。网关模式会话 Cookie 必须带 Secure。仅 `PRISM_GATEWAY_MCP=1` 可在该模式挂载 MCP，不能与本机 MCP、内存测试账号或当前 Compose 入口混用。网关模式下已登录会话用 `gatewayMcp` 标明接入可用。

授权与发现端点每个来源 IP 每分钟共 90 次，MCP 协议接口每分钟 120 次。Fastify 请求体默认上限 1 MiB，授权确认 4 KiB，令牌表单按授权组件限制为 56 KiB。服务关闭请求日志，返回通用错误。外部代理的日志和数据保留仍须由部署者独立核查。代理假设参照 [RFC 9700 第 4.13 节](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.13)。公网部署与真实跨厂商验收见[接入计划](PLAN-0.2.0.md)。
