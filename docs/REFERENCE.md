# Prism HTTP 与 MCP 参考

适用于 1.0.0 开发试用版。完整字段、类型、限制和工具说明随应用生成，见同一目录的 `openapi.json` 和 `mcp-tools.json`。两个文件分别来自当前 FastAPI 路由和 MCP 工具注册表。默认 HTTP 地址为 `http://127.0.0.1:8765`。

## 本地访问

桌面程序为每次启动生成令牌，除健康检查与预检外，HTTP 请求需携带 `X-Prism-Token`。SSE 进度流还支持 token 查询参数。不要转发令牌或包含令牌的 URL。独立启动的 Sidecar 若未设置 `PRISM_API_TOKEN`，不会校验令牌。不要把服务转发给其他机器。

普通 Agent 接入请使用 MCP，配置见[安装指南](TRIAL.md)。本地 HTTP 不接受模型密钥，桌面密钥请在「设置」中配置。

## 私人记录

- `POST /api/notes` 最小请求为 `{"body":"安装后在干净环境试运行"}`。可加 `title`、`problem`、`project`、`tags` 数组、`practice`、`conditions`、`result` 和 `extensions` 对象。可选的 `materials` 数组每项含 `kind`（`memo`、`task` 或 `conversation`）、来源说明 `source` 和原文 `text`。作者固定为 `user`。
- `GET /api/notes?q=环境&limit=40&offset=0` 查当前版本。用 `GET /api/notes/{note_id}/history` 读取全部修订。
- `PUT /api/notes/{note_id}` 提交正文和当前 `revision`，未提供的可选字段保持原值。用 `POST /api/notes/{note_id}/restore/{target}?revision=当前修订号` 恢复。冲突时 409 的 `detail` 为当前版本。已有 MCP 工具不读写私人记录。

## 知识单元

- `GET /api/units/problems` 返回各问题的 `problem`、`confirmed` 和 `candidates` 条数，不含空问题。
- `GET /api/units` 支持完整问题 `problem`、关键词 `q`、类型 `kind`、状态 `state`、文章 `item_id`、分页 `limit` 和 `offset`。结果按最近修改倒序。
- `POST /api/units` 提交 `itemId`、`kind`、`title`、`claim` 和 `quote`。类型可选 `concept`、`method`、`lesson`、`research`、`case`。引文必须逐字出现在本地正文。默认状态为 `candidate`，核对后用 `confirmed`。可选 `problem`、`principle`、`practice`、`conditions`、`limitations`。
- `PUT /api/units/{unit_id}` 发送完整编辑字段并带当前 `revision`。更新不可改用另一篇文章。重复记录或版本冲突返回 409，引文不符返回 422。删除使用 `DELETE /api/units/{unit_id}?revision=当前修订号`。来源仍有引用时删除来源返回 409。

## 对照与修订

- `GET /api/units/{unit_id}/review?revision=当前修订号` 返回同问题的对照项、来源数和历史快照。修订号不一致时返回 409。
- `POST /api/units/{unit_id}/links` 传入 `peer`、`baseRevision`、`peerRevision` 和 `relation`。取值为 `support`、`supplement`、`conflict`、`duplicate` 或 `replace`。后两种分别折叠 peer 或以 peer 取代当前条目。解除使用 `DELETE /api/units/{unit_id}/links/{link_id}`。
- `POST /api/units/{unit_id}/restore/{target}?revision=当前修订号` 恢复指定历史版本并生成新的修订号。

## 问答与版本化证据

`POST /api/qa` 和 MCP 的 `prism_evidence` 共享本地检索。结果保留 `evidence` 文章列表，并增加 `unitEvidence`。两类各自最多返回 `limit` 条。单元的 `id`、`revision`、`itemId`、`quote`、`startPos`、`fingerprint` 和 `url` 共同标识出处。查看 `exactProblem`、`conditions` 与 `limitations`，只把 `usable=true` 的单元作为可复用经验。若 `status=conflict` 应呈现分歧，若为 `insufficient` 应说明无法作答。文章、知识单元与生成结论均包含 `nature` 提示，取值为 `statement`、`opinion`、`inference`。

## 常用 HTTP 操作

- 文章的可选字段 `review` 提供 `labels`、`thin`、`skipped` 和 `reason`。跳过原因包括 `empty`、`headline`、`promotion`。只有详情 `GET /api/items/{item_id}` 可能包含非空的 `review.excerpt`。这是原文候选句，未核实。历史列表记录可能没有判断结果。

- `GET /api/processing` 查看队列和今日调用量。`GET /api/processing/tasks?limit=20&offset=0` 分页返回失败或已取消的任务。向 `POST /api/processing` 提交 `{"action":"retryTask","itemId":"文章 ID","stage":"distill"}` 重试指定阶段，向量索引用 `embed`。缺字段返回 422，任务状态已改变或不存在返回 409。重试仍受暂停、额度和外发设置约束。

- `GET /health` 返回服务版本、条目数、数据路径和模型配置状态。
- `GET /api/sources` 返回来源列表。用 `POST /api/sources` 添加来源，例如 `{"name":"My feed","kind":"rss","url":"https://example.org/feed"}`。该地址仅演示格式。
- `POST /api/sync/{source_id}` 返回异步任务。轮询 `GET /api/sync/{job_id}`，直到状态为 `done`、`error` 或 `cancelled`。采集完成后，提炼与向量索引可能仍在进行。部分成功时数据仍会保留，按源查看 `GET /api/sync/history`。
- `GET /api/items?q=Orion&limit=20` 使用关键词搜索。`GET /api/items/{item_id}` 获取已保存正文。列表可传 `source_id`、`status`、`tag` 和 `offset`。
- `GET /api/briefs/{day}` 使用本地发布日期，例如 `2026-12-16`。`GET /api/events?eventId=...` 查看完整时间线。
- `POST /api/qa` 可传 `{"question":"Orion","generate":false,"semantic":false}` 只读取本地证据。可选 `fromDay`、`toDay`、`sourceId`、`eventId` 和 `tag`。返回状态为 `answered`、`conflict`、`insufficient` 或 `evidence`。先按 `itemId` 对应证据，再检查 `quote`、`excerpt` 和 `url`。
- `GET /api/settings/privacy` 获取设备外发选择。用 `PUT` 向同一路径提交四个布尔字段，必须同时提供。例如 `{"distillation":false,"vectors":false,"answers":false,"webhooks":false}`。
- `POST /api/backups` 在本机创建备份。`POST /api/backups/restore` 首次传入 JSON 进行预览。用户明确确认后再传相同文件并带上 `confirm` 查询参数，其值为预览返回的校验值。此操作会替换知识库。

常见错误包括 401 令牌错误，404 记录不存在，409 任务冲突或功能已关闭，422 参数不合法，429 当日额度耗尽，503 服务暂不可用。不要盲目重复写入或重试模型请求。

## 项目授权与审核

以下 HTTP 路由要求配置并通过桌面令牌校验。未配置令牌的独立开发服务返回 403。

- `GET /api/agents` 列出项目和连接元数据。`POST /api/agents` 提交 `name`、`mode`（`read`、`pending`、`direct`），以及二选一的 `newProject` 名称或 `projectId`。可选 `canSuggest` 默认为 false，只读连接不可启用。只在创建响应返回一次令牌。`DELETE /api/agents/{grant_id}` 撤权。
- `GET /api/agent-records` 按 `state`（默认 `accepted`，另有 `pending`、`rejected`）、`q`、`offset`、`limit` 检索。`POST /api/agent-records/{record_id}/{action}` 的操作为 `accept`、`reject` 或 `confirm`。查询参数 `revision` 默认为 1，状态或版本冲突返回 409。
- `GET /api/agent-records/{record_id}/history` 返回 `history`（含最新版本）和 `proposals`。用 `PUT /api/agent-records/{record_id}` 提交 `{"revision":1,"changes":{"body":"纠正后的正文"}}`。用 `POST /api/agent-proposals/{proposal_id}/{action}` 采纳或拒绝建议，action 为 accept 或 reject。过期建议不能采纳。

## 项目 MCP 工具

使用桌面生成的 `mcp --project` 配置，环境变量 `PRISM_AGENT_TOKEN` 只用于该连接。指定项目模式或存在该变量时仅提供以下工具，凭据无效时调用失败。不要传入作者、项目、状态或人工确认字段。

- `prism_capture(request_id, task, body)` 新增手动选定的 Markdown，task 为任务引用。请求标识由 1 至 120 位字母、数字、点、冒号、下划线或连字符组成。
- `prism_save_experience(request_id, task, body, method, result, verification, attempts?, limitations?)` 补充做法、结果、验证范围、尝试及限制。两种写入返回 id、state、revision。同一连接和项目的请求标识跨工具共享，内容相同则返回已有记录的当前状态，否则拒绝。
- `prism_list_experiences(q?, limit?, offset?)` 只列本项目已入库 Agent 记录，默认 10 条，最多 50 条。请核对作者、验证范围和 confirmedAt。项目工具不能访问私人随手记或通用工具。

- `prism_get_context(task, limit?, max_chars?)` 在当前项目内按任务检索。条数默认 5，上限 20。紧凑 JSON 字符预算为 256 至 50000，默认 6000。无命中时 status 为 insufficient。missing 列出缺失字段，differentResults 提示同任务结果有差异。truncated 表示结果未完整返回，citationOnly 需按 ID 回查。
- `prism_get_knowledge(record_id, revision?)` 返回 record 及 currentRevision，默认读取最新版。历史版本可能已被纠正，引用时附 ID 和修订号。未入库、越权和不存在的记录均不可查。
- `prism_update_knowledge(record_id, revision, request_id, changes)` 仅提交修改建议，需要独立的建议权限。changes 允许修改 body，结构化经验另支持 attempts、method、result、verification 和 limitations。请求标识与新增共用，重试需保持内容不变。新建议为 pending，基础版本过期返回 conflict 和 current。采纳会产生新的未确认版本。工具没有代替用户确认、审核或直接覆盖的权限。

## 通用 MCP 工具

客户端启动 `prism-sidecar mcp` 后通过标准输入输出通信。配置里只填写绝对路径和参数，不传 HTTP 令牌或供应商密钥。此连接共 12 个工具。写操作限于订阅和 Webhook 管理，不含写入个人笔记、经验、知识单元或授予项目权限。下列工具读取本机数据库。

- `prism_list_sources` 列出来源。先获取真实 ID，再设置筛选条件。
- `prism_search` 检索关键词，`prism_recent_items` 读取最近条目，`prism_get_item` 读取指定条目的双语标题、摘要、要点、标签和原始链接，不返回完整正文。
- `prism_daily_brief` 按当地日期取简报，`prism_list_events` 沿事件 ID 查询完整报道链。
- `prism_evidence` 提取带来源的证据。可按日期、来源、标签、事件限定范围。默认只用本地关键词，也接受兼容的 1536 维查询向量。
- `prism_list_webhooks` 获取已注册的推送配置及投递状态。

以下操作会改变本机数据或引起后续外发，调用前应核实目标并获得用户授权。

- `prism_subscribe` 添加订阅，`prism_set_source_enabled` 暂停或恢复订阅。
- `prism_register_webhook` 注册接收端，新密钥只返回一次。请安全保存，不要写入日志或共享文档。`prism_set_webhook_enabled` 停用或恢复单个接收端。
