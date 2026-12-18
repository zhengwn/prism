# Prism — Architecture

本文描述 1.0.0 开发构建已实现的运行行为。版本交付和未来计划见 [Roadmap](./ROADMAP.md)，本机验证范围见 [README](../README.md#本地验证结果)。

[目标架构](design/knowledge-base.md)单独描述后续的跨材料引用、任务上下文和联网辨析。当前知识单元仍要求绑定文章与逐字引文，现有 MCP 订阅和 Webhook 管理工具不提供知识写入能力。

## 总览

```text
个人用户 → React WebView ── IPC ──→ Tauri 桌面壳 → 密钥库、进程生命周期
               │                         │
               └─ 回环 HTTP / SSE ──→ Python Sidecar
                                         │
Agent → MCP 客户端 ── stdio ──→ Python MCP 服务
                                │        │
                                └────────┴─→ Python 业务与存储模块 → SQLite
```

桌面端负责启动本地 HTTP 服务，MCP 进程由各自的客户端启动。二者可以独立运行。订阅抓取、模型服务、Webhook 和外部播放器会跨越本机边界，详见[隐私说明](PRIVACY.md)。通用 MCP 与项目 MCP 分别注册工具。两者均在本机文件权限边界内。

## 进程边界

- 桌面 WebView 通过 Tauri IPC 管理密钥和 Sidecar 生命周期，通过本地 HTTP 调用 Python 业务接口。服务默认监听 `127.0.0.1:8765`。
- Tauri 每次启动应用时生成令牌，通过 `PRISM_API_TOKEN` 注入 Sidecar。设置令牌后，除 `GET /health` 和 OPTIONS 预检外，请求需带 `X-Prism-Token`。仅 SSE 路径 `/api/distill/status/stream` 也接受 `?token=`。缺少或错误的令牌返回 401。独立启动且没有设置令牌时不检查该请求头。
- Unix 退出时先向进程组发送 SIGTERM，最多等待 5 秒，再强制结束仍存活的进程。Windows 通过 `taskkill /T /F` 清理进程树。详见 [sidecar.rs](../src-tauri/src/sidecar.rs)。

- macOS 本地试用包通过 [打包脚本](../scripts/package_mac.py) 将 PyInstaller 目录版运行时置于 `Contents/Resources/prism-runtime`，由应用内相对链接 `Contents/Frameworks` 定位。桌面壳和 MCP 继续使用 `Contents/MacOS/prism-sidecar`。Windows 保留单文件冻结程序。首次同步对应视频来源时才加载 B 站或 YouTube 采集库。
- [冻结入口](../python/packaging/entry.py)默认启动 HTTP 服务。`mcp` 子命令直接启动原有 stdio MCP，`mcp-config` 只输出客户端配置。两个服务独立运行，复用同一份 Python 运行时和本机数据库。MCP 由客户端管理，不依赖 HTTP 令牌。
- 桌面 `get_sidecar_url` 在随包二进制存在时额外提供 `mcpCommand`，自定义数据目录对应 `mcpDataDir`。设置页只复制命令和参数，不导出本次应用使用的 HTTP 令牌或模型密钥。
- macOS 正常退出可能只发出 `RunEvent::Exit`。Rust 在该事件和 `ExitRequested` 两条路径调用幂等关闭逻辑。常规 Sidecar 服务在 Uvicorn 等待请求退出前唤醒 SSE 订阅者，避免空闲进度流阻塞重启。
- [原生探针](../src-tauri/src/native_smoke.rs)仅在启用 `native-smoke` 的调试构建中编译。要求带测试标记的隔离数据目录，跳过旧系统钥匙串迁移。正式包不含该探针，不增加生产 IPC 命令或 WebView 权限。

## 数据流

### 首次启动与数据外发

[启动页](../src/pages/StartupPage.tsx)独立于工作区。仅在根路由启动时轮询本地健康接口，避免加载中的侧栏提前显示断开。每次健康请求限时 4 秒，6 秒后显示慢启动提示和设置入口，30 秒后显示重试并继续自动检查。所有本地查询和写操作均允许在操作系统报告离线时尝试连接回环地址。正常使用的端口仍是 8765，调试构建的原生测试使用 18765，避免访问用户实例。

[新手引导](../src/pages/GuidePage.tsx)只在应用根路由自动判断。空库且未跳过或完成引导时打开。已有条目或已关闭引导时进入收件箱，深链接保持原目标。引导复用真实信息源、单源同步、简报、证据和备份接口。证据请求明确关闭语义和生成。引导状态存于 WebView 本地存储，侧栏可再次进入。

[外发控制](../python/prism_sidecar/privacy.py)按数据目录保存在 `_meta.outbound_choices` 记录中。没有记录时沿用旧版条件，配置损坏时关闭全部四项。关闭后阻止领取新任务或发起对应请求，已在途的操作可能完成。恢复备份时保留本机选择。抓取、外部链接、嵌入播放器和 MCP 客户端的外部操作需分别管理。

### 采集与提炼

1. [任务编排器](../python/prism_sidecar/pipeline/orchestrator.py)接收手动或定时任务。全源和单源同步共用并发保护，显式补提炼的入队操作也受启动锁保护。已入队的后台任务可以和采集并行。手动请求冲突时返回 409。
2. [同步管线](../python/prism_sidecar/pipeline/sync.py)按源调用 `fetcher.fetch(source, lookback_days=...)`。抓取可并发，默认上限为 4，由 `PRISM_SYNC_FETCH_CONCURRENCY` 控制。抓取阶段不写库。
3. 按源顺序处理抓取结果。按 URL 去重后，原文和 FTS5 索引在同一事务提交。已配置模型、允许提炼且未命中跳过规则时，同一事务还会创建提炼任务。单条原文沿用 20 万字符的存储上限。无模型时仍保存文章，不会在日后配置密钥时自动批量消耗额度。
4. 每个源的结果写入 `sync_log`，任务汇总写入 `sync_jobs`。顶栏轮询最近 20 次同步和处理队列，通知已读状态只在本机存储最近 100 个任务 ID。提炼进度也支持 SSE。取消同步会在信息源边界生效，已提交的数据保留。

### 失败与恢复

| 阶段 | 持久化与计数 | 恢复方式 |
| --- | --- | --- |
| 抓取 | 整源失败计入 `failedFetch`。若抓取器返回部分条目，仍处理这些条目 | 记录源错误，保留首次回溯窗口，允许重试 |
| 查重或入库 | 每个失败条目计入 `failedInsert`，继续处理后续条目 | 重抓该源，跳过已提交 URL |
| 提炼或向量化 | 单独记录在 `processing`，已完成的采集任务不随之改变 | 保留原文，可重试失败和已取消的任务 |

只有抓取和入库均成功才更新 `lastSyncedAt`、清除采集冷却并完成首次采集标记。新采集的 `lastError` 记录抓取和入库异常。首次默认回溯 30 天，之后默认 7 天。重新抓取依赖上游仍返回相关内容，不能保证找回已经过期的条目。

调度器默认每天北京时间 09:00 同步，跳过冷却中的源，每小时第 30 分钟检查已到重试时间的失败源。手动重试不受冷却限制。可通过 `PRISM_DAILY_SYNC_HOUR`、`PRISM_DAILY_SYNC_TZ` 调整时间，`PRISM_DAILY_SYNC_DISABLED=1` 关闭两项定时任务。

### Agent 调用

[stdio 工具注册表](../python/prism_sidecar/mcp_server.py)复用数据库初始化、存储与问答逻辑。首次连接空目录会创建数据库，预置订阅由桌面服务初始化。SQLite 使用 WAL 与 5000 毫秒忙等待上限。跨进程同时写入仍可能失败。

- 8 个读取工具覆盖来源、文章搜索与详情、简报、事件、版本化证据和 Webhook 列表。
- 4 个管理工具负责添加与启停订阅、注册与启停 Webhook。没有删除来源或写入知识单元的 MCP 工具。参数和返回值见[接口参考](REFERENCE.md)。
- `prism_evidence` 可返回个人知识和原文引文。MCP 本机查证不调用远端模型，客户端对结果的后续处理由客户端控制。

[Webhook 投递](../python/prism_sidecar/webhooks.py)由 HTTP 服务侧的管线执行。未入队的新文章在单源采集后进入分发流程，已入队的文章在提炼成功或最终失败后进入分发流程。是否实际投递还取决于外发开关、接收端启用状态、来源和生成标签筛选。

注册与投递前校验 HTTP(S) 地址及解析结果。请求签名使用 `X-Prism-Signature`，接收端需要验证签名。连续失败达到 `PRISM_WEBHOOK_MAX_FAILS` 时自动停用，投递失败不会回滚已保存的文章。不要在日志或示例中放入真实密钥。

## API 契约

以 [FastAPI 路由](../python/prism_sidecar/app.py)、[Pydantic 模型](../python/prism_sidecar/models.py)和[前端类型](../src/types/index.ts)为准。模型响应使用 camelCase，查询参数以各路由声明为准。

### 健康检查与信息源

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/health` | — | `HealthInfo` |
| GET | `/api/sources` | — | `Source[]` |
| POST | `/api/sources` | `SourceCreate` | `Source` |
| GET | `/api/sources/{source_id}` | — | `Source` |
| PATCH | `/api/sources/{source_id}` | `SourcePatch` | `Source`（v0.2a 引入） |
| DELETE | `/api/sources/{source_id}` | — | `{ok: true}`，有关联知识单元返回 409 |

### Items 与检索

| 方法 | 路径 | 参数或请求体 | 返回 |
| --- | --- | --- | --- |
| GET | `/api/agents` | — | 项目和有效连接元数据 |
| POST | `/api/agents` | `GrantRequest` | 建立连接，令牌仅返回一次 |
| DELETE | `/api/agents/{grant_id}` | — | 撤销连接，保留历史记录 |
| GET | `/api/agent-records` | `state, q, limit, offset` | 桌面按状态查看提交 |
| POST | `/api/agent-records/{record_id}/{action}` | `accept, reject, confirm`、查询参数 `revision` | 人工审核或确认当前版本，旧客户端默认 v1 |
| GET | `/api/agent-records/{record_id}/history` | — | 仅桌面，当前版、历史与全部建议 |
| PUT | `/api/agent-records/{record_id}` | `Change` | 按预期修订号纠正已入库内容，冲突返回 409 |
| POST | `/api/agent-proposals/{proposal_id}/{action}` | `accept, reject` | 采纳检查基础版本，过期仍可拒绝 |
| GET | `/api/notes` | `q, limit, offset` | 私人记录最新版，默认 40 条，最多 100 条 |
| POST | `/api/notes` | `NoteDraft` | 仅正文必填，返回首版 |
| PUT | `/api/notes/{note_id}` | `NoteEdit` | 正文和预期修订号必填，冲突返回 409 和当前记录 |
| GET | `/api/notes/{note_id}/history` | — | 全部版本，新的在前 |
| POST | `/api/notes/{note_id}/restore/{target}` | `revision` | 按旧版追加新修订 |
| GET | `/api/units/{unit_id}/review` | `revision` | 当前对照、历史、支持来源数 |
| POST | `/api/units/{unit_id}/links` | `LinkRequest` | 双方版本匹配后记录关系，返回 Link |
| DELETE | `/api/units/{unit_id}/links/{link_id}` | — | 解除关系，保留双方单元 |
| POST | `/api/units/{unit_id}/restore/{target}` | `revision` | 从历史快照创建新修订，冲突返回 409 |
| GET | `/api/units/problems` | — | 非空问题及已确认、候选数量，按最近修改排序 |
| GET | `/api/units` | `q, problem, kind, state, item_id, limit, offset` | `KnowledgeUnit[]`，默认 40 条，最多 100 条 |
| POST | `/api/units` | `Draft` | 新增知识单元，必须关联一条本地正文引文 |
| PUT | `/api/units/{unit_id}` | `Edit` | 全量编辑，核对 revision 和正文指纹，冲突返回 409 |
| DELETE | `/api/units/{unit_id}` | `revision` | 删除指定版本的知识单元，保留文章 |
| GET | `/api/items` | `source_id, status, q, tag, limit, offset` | `KnowledgeItem[]`，有关键词时走 FTS5 |
| GET | `/api/items/{item_id}` | — | `KnowledgeItem`，详情包含可空的 `content`，列表不加载原文 |
| PATCH | `/api/items/{item_id}` | `{"status":"starred"}` 等 | 更新后的 `KnowledgeItem` |
| GET | `/api/tags` | — | `TagCount[]` |
| POST | `/api/items/{item_id}/tags` | `{"tag":"研究"}` | 更新后的 `KnowledgeItem` |
| DELETE | `/api/items/{item_id}/tags` | 查询参数 `tag` | 更新后的 `KnowledgeItem` |
| DELETE | `/api/items/{item_id}/tags/{tag}` | 路径参数 `tag` | 更新后的 `KnowledgeItem` |
| GET | `/api/search/status` | — | 语义搜索可用性、已索引和待索引数量 |
| POST | `/api/search/reindex` | `batch_limit` 默认 500，范围 1–1000 | 异步入队，`queued` 为本次入队量，最终索引数量查 `/api/search/status` |
| GET | `/api/search/semantic` | 必填 `q`，可选 `source_id, status, tag, limit, offset` | `KnowledgeItem[]`，额度耗尽返回 429，向量服务异常返回 503 |

### Sync

| 方法 | 路径 | 返回 | 行为 |
| --- | --- | --- | --- |
| POST | `/api/sync` | `SyncResult` | 异步同步全部已启用源 |
| POST | `/api/sync/{source_id}` | `SyncResult` | 单源同步，供重试使用 |
| GET | `/api/sync/{job_id}` | `SyncResult` | 按任务 ID 轮询进度 |
| POST | `/api/sync/{job_id}/cancel` | `{jobId, cancelled: true}` | 接受取消请求，最终状态以轮询结果为准 |
| GET | `/api/sync/jobs?limit=10` | `SyncResult[]` | 按任务汇总，最近启动的排在前面 |
| GET | `/api/sync/history?sourceId=src_hn&failuresOnly=true&limit=5` | `SyncLogEntry[]` | 按源记录，筛选后取最近结果。省略参数时查所有源，含成功记录，默认 10 条 |

`SyncResult` 包含 `jobId, sourceId, status, startedAt, finishedAt, sourcesTotal, sourcesDone, failedSources, itemsNew, itemsDistilled, failedFetch, failedInsert, failedDistill, error`。状态枚举为 `pending`、`running`、`done`、`error` 和 `cancelled`。

部分失败与全部失败都使用 `error` 状态。任务的 `error` 记录首个错误，查看各源原因需查询历史。`failedSources` 按出错源记录计数，同一源出现多个阶段错误仍只计一次。`failedFetch` 的单位是源，`failedInsert` 和 `failedDistill` 的单位是条目。历史中的 `failuresOnly=true` 排除成功记录及停用跳过的记录。信息源页展示最近五次失败。

v0.6 的同步任务只追踪采集。保留 `itemsDistilled` 和 `failedDistill` 以兼容历史数据，新采集任务这两个值为 0。处理进度单独读取。

### 事件与简报

| 方法 | 路径 | 返回 | 行为 |
| --- | --- | --- | --- |
| GET | `/api/events` | `Feed` | 按事件分页，传 `eventId` 可解析合并前的旧 ID 并查看完整时间线 |
| POST | `/api/events/edit` | `{eventId}` | `action` 为 `mute`、`unmute`、`merge` 或 `split`。需要 `eventId`，合并另传 `targetId`，拆分另传 `itemIds` |
| POST | `/api/events/topics` | `{ok: true}` | 传入 `topic` 和布尔值 `following`，关注或取消关注 |
| GET | `/api/briefs` | `Edition[]` | 日期降序，`count` 仅统计未屏蔽的事件 |
| GET | `/api/briefs/{day}` | `Feed` | 按本地发布日期读取，例如 `2026-12-16`，没有报道时返回空列表 |
| POST | `/api/briefs/{day}` | `Feed` | 幂等登记日期并返回最新内容，包括空白日期 |

**归组。** [events.py](../python/prism_sidecar/events.py) 在原文写入事务中提取标题的拉丁词、中文双字组合、产品名、版本和规格。从发布时刻前后 7 天内按共享特征及时间距离选取至多 100 篇候选，保守匹配最接近的事件。新条目只归组一次。合并保留目标 ID 并为旧 ID 建立指向，拆分只允许移动同一事件的非空真子集。操作写入纠错记录，不修改原始条目。

**日期与出处。** 以入库时系统时区换算并保存报道的发布日期。每个日期最多一份简报，采集结束也登记当天。简报由已保存的日期、成员关系和当前条目计算，迟到的报道、提炼结果和用户纠正都会反映到相应日期。移除信息源会级联移除对应报道，存在引用该源的知识单元时删除会被拒绝。简报的 `kind` 为 `new` 或 `update`，后者仅包含当天新增引用。跨日查询为 `timeline`。每条 `changes` 复用已提炼摘要，去除相同文本及此前已出现的摘要，`itemIds` 指向 `articles` 内的来源。无摘要时仅展示原始报道。

**筛选与排序。** 两种 Feed 查询均支持 `limit`（默认 50，最多 200）、`offset`、`q`、`interest` 和 `includeMuted`。匹配范围包括双语标题、来源名、自动标签和用户标签。命中一篇时保留该组所有引用。默认排除被屏蔽事件，按命中的关注主题数降序，再按报道时间倒序。MCP 的 `prism_daily_brief` 和 `prism_list_events` 共用这条只读路径，参数名使用 snake_case。

**通知。** 沿用桌面通知开关。首次加载、手动同步及没有新增内容时不提醒。成功后台同步有新增且当天已有未屏蔽事件时，将当天首次提醒合并为简报通知。当天后续同步沿用新增条目通知。

### 知识库问答

| 方法 | 路径 | 返回 | 行为 |
| --- | --- | --- | --- |
| POST | `/api/qa` | `Answer` | 提交 `Question`，先检索，按开关选择生成 |
| POST | `/api/qa/timeline` | `Timeline` | 相同筛选条件下的本地关键词结果，按发布时间倒序，查询参数 `offset` 默认 0 |
| POST | `/api/qa/export` | `{path}` | 提交已显示的 `Answer`，核对条目、片段和链接后生成 Markdown，证据已变化时返回 409 |
| GET | `/api/questions` | `SavedQuestion[]` | 返回问题、筛选条件、上次查看时间及新增匹配数 |
| POST | `/api/questions` | `{id}` | 保存完整的 `Question`，相同请求重复保存复用 ID |
| POST | `/api/questions/{question_id}/ask` | `Answer` | 按原配置重新提问，更新已查看时间至本次检索开始时刻 |
| DELETE | `/api/questions/{question_id}` | `{ok}` | 删除保存的问题，保留条目 |

**范围与检索。** [qa.py](../python/prism_sidecar/qa.py) 接收 1–500 字符的 `question`，可组合 `fromDay`、`toDay`（本地发布日，含两端）、`sourceId`、`tag`（用户或 AI 标签）和 `eventId`（兼容合并前的 ID）。未知字段和倒置日期返回 422。`limit` 默认为 10，上限 25。`language` 支持 zh 和 en，`semantic`、`generate` 默认开启，关闭两者仅检索本地。

**知识单元路径。** `unitEvidence` 与文章 `evidence` 分开，各受同一个 limit 限制。先在相同文章范围内匹配规范化问题或覆盖全部检索词的单元字段，排除折叠项，校验文章指纹和引文位置。同题优先，再按可用性和修订时间排序。冲突标记保留，范围外的条目内容不随结果返回。只有已确认、当前有效且无待核对关联或冲突的记录标记为 `usable`。命中时不调用在线服务，按情况返回 `evidence`、`conflict` 或 `insufficient`。Markdown 导出重新匹配并校验单元内容、修订号及关系状态。纠错后只走本地刷新。

关键词路径通过 FTS5 召回英文前缀及中文相邻双字词。可选向量路径对范围内已索引条目计算余弦距离，保留距离不超过 0.4 的候选。两路在排名前使用同一筛选条件，按倒数排名融合，读取原文前再次校验范围。向量服务失败时回退到关键词结果。片段上限 600 字符，优先原文，旧条目缺少原文时会标出摘要或标题来源。只读 MCP 工具 `prism_evidence` 复用同一检索函数，不调用外部服务，可以接收调用方提供的兼容查询向量。

**回答和引用。** `status` 可为 `answered`、`conflict`、`insufficient` 或 `evidence`。结论和分歧各自包含 `text`、`itemId` 和 `quote`。引用必须属于本次结果且逐字出现在相应片段内，模型生成的分歧需有至少两个来源。标题或摘要回退不作为生成材料。文章与单元按措辞提示陈述、观点和推断，模型结论也可显式返回 `nature`。额外检查数字及短句中的否定表达。引用不通过时隐藏生成内容并返回 `unverified`。无模型、额度耗尽或生成异常仍返回证据。这些检查无法完整验证语义蕴含关系。

**保存和提醒。** 保存问题及范围，不保存生成答案。仅对上次查看后新入库且仍符合条件的条目进行本地关键词计数。问答页或已开启桌面通知时每分钟刷新一次，系统通知只展示有新增匹配的问题数量。导出使用当前结果，在数据目录的 `exports/` 创建权限受限的明文文件，不重新请求模型。

### 后台处理

| 方法 | 路径 | 返回 | 行为 |
| --- | --- | --- | --- |
| GET | `/api/processing` | `Status` | 提炼与向量化各状态的累计数量、暂停源、额度、供应商可用性 |
| GET | `/api/processing/tasks` | `list[RetryTask]` | 失败和已取消任务，按 `limit`（1–100）和 `offset` 分页，含文章、来源、阶段、尝试次数与错误类型 |
| POST | `/api/processing` | `Status` | 请求体含 `action`。按源 `pause` / `resume` 传 `sourceId`，单项 `retryTask` 传 `itemId` 和 `stage`，全局 `retry` / `cancel`，设置 `limit` 传 `dailyLimit` |

[后台处理器](../python/prism_sidecar/pipeline/processing.py)为提炼和向量化各运行一个消费者。每个条目每阶段只有一条任务。状态为 `queued`、`running`、`done`、`failed` 或 `cancelled`。提炼结果、任务完成标记和新向量任务一起提交。未启用 MiniMax 或 sqlite-vec 时向量任务留在队列里。启动时将中断的运行中任务重新排队。若外部服务已响应但本地事务未提交，重启后可能再次调用服务。

普通失败在 5 秒、10 秒后重试，每轮最多尝试三次。密钥失效时暂停继续提炼。暂停某个源只阻止领取新任务。取消会停止当前未完成的后台工作，后续新采集仍能入队。批量重试重新排队失败及已取消的任务。

每日额度为 0–1,000,000，0 表示不限。按本机日期计数，后台领取任务、交互式语义查询及生成回答时先在事务内预扣一次，失败、取消或崩溃不退还。额度统一覆盖提炼、向量化、语义查询、回答生成与重试。关键词搜索不消耗额度。

### 本地备份

| 方法 | 路径 | 返回 | 行为 |
| --- | --- | --- | --- |
| POST | `/api/backups` | `BackupInfo` | 新建备份，返回本机路径、数量和校验值 |
| POST | `/api/backups/restore` | `BackupInfo` | 传入 JSON 文件内容。默认只校验预览，确认时重新上传相同内容并携带 `?confirm=<checksum>` |

[备份格式 v8](../python/prism_sidecar/backups.py)保存订阅、已存原文、阅读与收藏状态、提炼结果、用户标签、按源暂停设置、事件归属、合并别名、纠错记录、简报日期、关注主题、保存的问题、已查看时间、知识单元、修订与关系，以及私人记录的全部版本、Agent 项目、全部提交、审核状态、修订历史和建议。v7 没有历史和建议，按首版读取。恢复事务清空本机项目连接，回滚时保留原授权。v6 不含 Agent 数据。v5 及更早文件不含私人记录。v4 没有修订与关系。v1 至 v3 仍可恢复且不含知识单元。v1 和 v2 文件还缺少保存的问题。v1 导入时，按原文重新归组。v2 及以上校验事件引用和条目完整性，恢复时重建匹配索引。排除密钥库、Webhook 配置、模型设置、历史日志、任务和向量。过滤常见凭据字段，但备份仍含私有内容，须按敏感明文保管。SHA-256 用于检测损坏，不能证明文件来源。

仅在没有运行中的采集和处理任务时恢复，否则返回 409。先保存当前知识库，再在写事务内替换订阅和条目、清理历史与队列、重建全文索引，失败回滚。原有本机密钥、Webhook 配置和额度保留。待提炼内容和向量可手动重新入队。大库备份和恢复会占用与数据量相关的内存和写锁。

### Distill

| Method | Path | Returns | 备注 |
|---|---|---|---|
| GET | `/api/distill/pending-count` | `{pending: int}` | 未提炼且未被本地规则标记为跳过的条目数 |
| GET | `/api/distill/status` | dict | 整体提炼进度快照（`isRunning`/`pending`/`distilled`/`failed`/`currentTitle`/…） |
| GET | `/api/distill/status/stream` | `text/event-stream` (SSE) | 实时进度推送，前端 `useDistillProgress` hook 订阅 |
| POST | `/api/distill/redistill` | `RedistillResponse` | 后台处理待提炼条目，`batch_limit` 默认 1000，范围 1–5000。初始响应包含 `startedPending`，最终结果通过进度接口获取 |

手动补提炼和新采集使用同一队列。同步取消只作用于采集，后台任务通过 `POST /api/processing` 取消。

### Settings

| Method | Path | Returns | 备注 |
|---|---|---|---|
| GET | `/api/settings/privacy` | `Choices` | 本机外发开关 |
| PUT | `/api/settings/privacy` | `Choices` | 完整提交四个布尔字段 `distillation`、`vectors`、`answers`、`webhooks` |
| GET | `/api/settings/providers` | `ProviderSchema[]` | 每个 provider 的 Settings-UI 元数据（当前 2 个：deepseek/minimax） |
| GET | `/api/settings/llm` | `LlmConfig` | 当前 active provider（不含 key） |
| POST | `/api/settings/llm` | `LlmConfig` | 切换 active provider；body 带 `apiKey` 会被 400 拒绝——key 只走 Tauri keystore + env 注入，不经过 sidecar HTTP |

API 密钥字段即使显式传入空字符串或 null 也会被拒绝。

### 双语 KnowledgeItem

```typescript
interface KnowledgeItem {
  // 兼容字段（display 用）
  title: string;            // = titleZh ?? titleEn
  summary?: string;         // = summaryZh ?? summaryEn
  keyPoints?: string[];     // = keyPointsZh
  tags?: string[];          // = tagsZh
  // 双语（持久化）
  titleEn: string;
  titleZh?: string;
  summaryEn?: string;
  summaryZh?: string;
  keyPointsZh?: string[];
  tagsZh?: string[];
  userTags?: string[];       // 用户手动添加的标签
  // 状态
  content?: string | null;  // 详情原文
  distilledAt?: string;     // 提炼完成时间
  review?: ArticleReview | null; // 本地分类与材料提示，逐字片段只随详情返回
  // ... 其他 meta
}
```

## 目录结构

| 模块 | 主要职责与入口 |
| --- | --- |
| [前端路由](../src/App.tsx) | 启动、引导、收件箱、简报、知识库、问答、信息源、设置 |
| [布局](../src/components/layout/) | 侧栏、顶栏、任务与通知、详情、知识单元编辑器 |
| [客户端](../src/lib/api.ts) 与 [类型](../src/types/index.ts) | HTTP、IPC、共享字段。查询参数遵循路由声明 |
| [桌面壳](../src-tauri/src/lib.rs) | [进程](../src-tauri/src/sidecar.rs)、[配置 IPC](../src-tauri/src/secrets.rs)、[密钥](../src-tauri/src/keystore.rs) |
| [采集与处理](../python/prism_sidecar/pipeline/) | 编排、逐源入库、持久化后台任务与待提炼查询 |
| [材料判断](../python/prism_sidecar/quality.py) 与 [知识单元](../python/prism_sidecar/units.py) | 跳过规则、逐字引文、关系和修订 |
| [事件](../python/prism_sidecar/events.py) 与 [问答](../python/prism_sidecar/qa.py) | 简报、分组、证据检索与导出 |
| [存储](../python/prism_sidecar/store/) | 实体读写、全文索引维护与写事务 |
| [发布脚本](../scripts/) | 接口生成、打包、安装校验与迁移演练 |

工程边界见 [AGENTS.md](../AGENTS.md)，构建要求见[开发说明](../README.md#quick-start)。

## 数据 Schema

新条目写入时由 `quality.py` 根据保存的正文计算内容标签、材料长度提示和跳过原因，轻量结果保存在 `items.metadata_json._prismReview`，读取时映射至 `KnowledgeItem.review`。跳过项保留 `distilled_at=NULL`，不进入提炼队列或手动补提炼，不消耗模型额度。已启用的 Webhook 仍按原规则通知。详情请求在本地从现存正文选取最多一个逐字片段，列表不携带片段。旧条目仅在详情读取时临时分类，不回写或改变旧队列。

当前数据库版本为 **v15**。[项目连接](../python/prism_sidecar/agents.py)使用随机 256 位令牌，本机只存 SHA-256 摘要。八个项目接口必须通过桌面令牌中间件，未配置桌面令牌时关闭。指定 `--project` 或环境中存在 `PRISM_AGENT_TOKEN` 时，stdio 仅注册六个项目工具。每次调用在同一写事务内验证授权并按稳定项目 ID 限定数据。项目、连接和请求标识联合唯一。Agent 新增记录的初始修订为 1。另行授予 `canSuggest` 后可提出修改，所有修改由用户决定。接纳和确认分别保留审核及确认时间。拒绝与待审记录不参与项目读取。项目记录不进入旧 MCP、文章、问答、向量和 Webhook 管线。

[任务上下文](../python/prism_sidecar/project_context.py)使用授权事务只选取单个项目已入库的最新版。桌面 Agent 列表和 MCP 项目列表共用匹配排序，列表也支持字面子串。任务查询对中文按相邻双字、其他文字按词匹配，依次按命中词数、任务字段命中数、确认状态和时间排序。相同任务的不同结果仅提示对照。预算按紧凑 JSON 字符数计算，无法完整容纳的记录只返引用，避免截去限制条件。当前按项目扫描，尚未针对大库优化。

[修订逻辑](../python/prism_sidecar/revisions.py)保留原作者、任务与请求标识。新建和建议共享请求标识去重。采纳建议与人工编辑都在事务内核对修订、存储旧快照、追加版本号并清空确认。已采纳建议由 proposalId 关联，拒绝不改变正文。项目工具可读同一项目已入库记录的历史，不能读取建议列表。备份校验连续版本、归属及建议与采纳结果的对应关系。v14 升级后既有授权的建议权限均关闭。

[私人记录](../python/prism_sidecar/notes.py)按 ID 与连续修订号追加 JSON 快照。首版保留原始输入，后续版本同时保存 Markdown、结构化字段和手动附加的来源材料。项目、问题、标签暂用文本组织。写事务内检查版本，恢复也生成新版本。v6 备份检查修订连续性、作者与创建时间，支持导入 v1 至 v5。知识库使用独立搜索词，通过两个本地请求同时查找当前记录的文本子串和文章全文索引。记录不进入文章、向量、问答、Webhook 或 MCP 路径。

RC6 在同一事务中把旧版本写入 `unit_history` 并更新当前版本。`unit_links` 固定双方的修订号，视图 `live_links` 只纳入双方版本仍匹配的关系。重复折叠不删除数据，取代禁止成环，有争议和已被取代与人工确认状态分开。v5 备份验证历史引文、引用版本及关系图，支持 v1 至 v4 恢复。删除单元级联删除该单元的历史和关系。

v11 新增 `knowledge_units`，通过外键引用文章，原文保存在文章表。保存时验证引文逐字匹配，记录首次出现的 Unicode 码点位置、正文 SHA-256、更新时间和修订号。每篇允许多个条目，同篇相同引文和命题不能重复。写入和删除在事务中核对修订号，RC6 起保留修订历史。恢复 v4 及以上备份前验证全部引用和指纹，恢复时先清除旧单元再替换来源与文章。业务实现见 [units.py](../python/prism_sidecar/units.py)。

更早的升级依次引入正文、分阶段失败计数、包含正文的全文索引、后台队列、事件和已保存问题。数据库实际表定义及迁移以 [db.py](../python/prism_sidecar/db.py) 为准，备份字段以 [backups.py](../python/prism_sidecar/backups.py) 的版本白名单为准。应用版号与两种格式各自独立。

| 数据组 | 本机存储 | 备份 v8 |
| --- | --- | --- |
| 订阅和文章 | `sources`、`items`、`item_tags`、`processing_paused` | 保留 |
| 事件与关注 | `events`、`daily_briefs`、`event_items`、`event_edits`、`followed_topics` | 保留 |
| 问题与知识 | `saved_questions`、`knowledge_units`、`unit_history`、`unit_links` | 保留 |
| 私人记录与材料 | `note_revisions` | 保留所有版本 |
| Agent 项目与提交 | `agent_projects`、`agent_records` | 含待审核及已拒绝记录 |
| Agent 修订与建议 | `agent_history`、`agent_proposals` | 保留历史、建议正文与审核状态 |
| 项目连接 | `agent_grants` | 不导出 |
| 可重建索引 | `items_fts`、`event_terms`、可选的 `items_vec` | 恢复时重建全文和事件索引，向量需另行重建 |
| 设备与运行状态 | 处理队列、额度、隐私开关、同步记录和 Webhook 配置 | 不导出 |

默认数据库为 `~/.prism/data.db`，可通过 `PRISM_DATA_DIR` 指定目录。文章写入和全文索引维护通过同一[写事务](../python/prism_sidecar/store/_tx.py)提交。全文搜索无需向量服务。

## 安全模型

- **本地优先**：订阅和知识库存入本机 SQLite。在线提炼、向量化、语义查询、模型问答及 Webhook 会向相应服务发送内容。
- **loopback only**：Python sidecar 只听 `127.0.0.1`，不暴露公网
- **Tauri capabilities**：webview 默认不能调系统命令，必须显式 allow
- **CSP**：[Tauri 基础配置](../src-tauri/tauri.conf.json)的 `app.security.csp` 默认拒绝加载。生产包仅允许应用脚本、样式和字体，本地及 data 图片，应用自身、Tauri IPC 与 127.0.0.1:8765 连接。首屏脚本由 Tauri 在构建时提供哈希。第三方框架仅允许 player.bilibili.com 和 www.youtube-nocookie.com，点击后才创建，切换条目时销毁。原生测试构建单独将连接端口替换为 18765。
- **密钥**　本机加密文件使用 AES-256-GCM，Unix 文件权限为 0600。主密钥与密文处于同一用户目录，仍需保护账户和目录副本。默认读取只提供配置状态、末四位等元数据，用户主动点击查看时才调用 `reveal_llm_key`。
- **网络与配置**　HTTP 只接受 127.0.0.1 或 localhost 主机。浏览器提供 Origin 时仅接受 Tauri 和本机 Vite 白名单，陌生来源在业务处理前被拒绝。无 Origin 的本机客户端仍须按桌面令牌规则认证。保存配置后由桌面壳重启服务，仅注入当前供应商所需的环境变量。HTTP 设置接口拒绝明文密钥。
- **旧凭据迁移**　桌面初始化时尝试一次性幂等迁移。首次读取旧凭据可能触发系统授权提示。迁移与旧凭据清理的失败路径见[实现及测试](../src-tauri/src/keystore.rs)。

## 性能预算

原始目标为冷启动到首屏低于 1.5 秒、同步 100 条低于 30 秒、单次搜索低于 200 毫秒、空闲内存低于 300 MB。当前开发构建没有这些指标的实测结论。同步耗时需要分别记录采集和模型提炼。早期安装包低于 30 MB 的目标未达成，历史 macOS ARM64 自包含 DMG 约 80 MB，见 [Roadmap 的打包记录](./ROADMAP.md)。

## 验证范围

[本地验证结果](../README.md#本地验证结果)记录各测试套件的版本、日期和结果。[CI](../.github/workflows/ci.yml)在 Linux 运行 Python、前端、Rust 和浏览器检查。[候选版验收记录](ACCEPTANCE.md)包含真实旧版升级与冷备份恢复证据。原生验证由 [Desktop trial](../.github/workflows/desktop-trial.yml) 单独编排，执行范围和待办见 [Roadmap](./ROADMAP.md)。

同步可靠性回归覆盖[真实 RSS 解析和补收](../python/tests/test_sync.py)、[混合失败计数和历史筛选](../python/tests/test_api.py)、[旧库迁移](../python/tests/test_store_transactions.py)与[中文重试流程](../e2e/smoke.spec.ts)。浏览器测试使用模拟 Sidecar。
