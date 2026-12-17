# Prism Sidecar

Python 3.11.5+ 后端负责采集、提炼、知识单元、问答、备份和 MCP。HTTP 与 stdio 是两个进程，共享 SQLite。产品方向见[定位](../docs/PRODUCT.md)，已实现行为见[架构](../docs/ARCHITECTURE.md)。

## 跑起来

从仓库根目录启动一个隔离的开发实例。以下为 macOS 或 Linux 示例。测试目录由本次命令创建，关闭定时采集后仍可手动同步。

```sh
(cd python && uv sync)
PRISM_DATA_DIR="$(mktemp -d)" PRISM_DAILY_SYNC_DISABLED=1 npm run sidecar:dev
```

独立启动默认监听 `http://127.0.0.1:8765`，可用 `curl http://127.0.0.1:8765/health` 检查。若桌面应用已占用该端口，可在 `python/` 下运行 `PRISM_DATA_DIR="$(mktemp -d)" PRISM_DAILY_SYNC_DISABLED=1 uv run prism-sidecar --port 18766`，并相应修改示例请求地址。不要停止用户实例或把接口暴露到外网。桌面实例的认证方式见[进程边界](../docs/ARCHITECTURE.md#进程边界)。

## 常用路由

- `GET  /health` — 健康检查
- `GET  /api/sources` — 列出所有订阅源
- `POST /api/sources` — 添加订阅源
- `GET  /api/sources/{source_id}` — 查看单个源
- `DELETE /api/sources/{source_id}` — 删除源，有关联知识单元时返回 409
- `GET  /api/items` — 列出文章（支持 `source_id`、`status`、`q`、`tag`、`limit`、`offset`，`q` 走 FTS5 全文搜索）
- `GET  /api/items/{item_id}` — 获取文章详情及已保存的原文
- `POST /api/sync` — 触发所有已启用源同步（异步 job，轮询 `GET /api/sync/{job_id}`）
- `POST /api/sync/{source_id}` — 手动重试单源
- `GET /api/sync/history?sourceId=src_hn&failuresOnly=true&limit=5` — 最近五次失败
- `POST /api/distill/redistill` — 后台重提炼待处理条目

- `GET /api/processing` 和 `POST /api/processing` — [后台任务进度与控制](../docs/ARCHITECTURE.md#后台处理)
- `POST /api/backups` 和 `POST /api/backups/restore` — [本地备份、校验和恢复](../docs/ARCHITECTURE.md#本地备份)

同步结束表示采集结束，提炼和向量化独立运行。采集出现部分失败时任务状态为 `error`，已提交的条目保留。分阶段计数和重试规则见[同步契约](../docs/ARCHITECTURE.md#sync)。

## 隐私与接口文档

`GET /api/settings/privacy` 读取外发选择。使用 `PUT` 向相同路径提交四项布尔值。详见[数据流和关闭方式](../docs/PRIVACY.md)。在仓库根目录执行 `npm run reference` 从 FastAPI 和 MCP 生成接口定义，输出到 `python/build/reference/`。发行候选包会把它们放到资源目录的 `docs/` 中。

## 材料与知识单元

文章与知识单元分别由 `store/items.py` 和 `units.py` 管理。`quality.py` 决定是否跳过提炼。空正文、仅标题和命中的纯推广条目不进入补提炼。单元须有文章 ID 和原文引文。创建、修订、关系、撤销和历史恢复见[请求示例与字段](../docs/REFERENCE.md#知识单元)。批量重试与单项重试都受额度和外发设置约束。

## 证据与问答

`POST /api/qa` 接收问题和可选筛选字段。独立启动且未启用令牌的 Sidecar 可用以下请求检查纯本地路径。

```sh
curl -H 'Content-Type: application/json' \
  -d '{"question":"Orion 支持多少种语言？","fromDay":"2026-01-01","semantic":false,"generate":false}' \
  http://127.0.0.1:8765/api/qa
```

`qa.py` 同时服务 `POST /api/qa` 与 `prism_evidence`。先看 `unitEvidence` 的版本、`usable` 和条件，再核对 `evidence` 的文章出处。命中单元时仅执行本地查证。标题或摘要回退不能作为生成依据。[问答契约](../docs/ARCHITECTURE.md#知识库问答)列出回答状态、保存问题、时间线与导出接口。问题提醒只执行本地 FTS5 查询。

## 事件和简报

从 `GET /api/briefs` 选择日期，调用 `GET /api/briefs/{day}` 读取当天报道，沿 `GET /api/events?eventId=...` 追溯完整时间线。详情见[事件与简报](../docs/ARCHITECTURE.md#事件与简报)。当前数据库 Schema v12，备份 v5 包含 13 张表，兼容导入 v1 至 v4。旧格式不含的记录不会保留，恢复前先预览并核对备份。

## MCP server

安装包使用同一个冻结程序的两个入口。运行 `prism-sidecar mcp` 启动 stdio 服务，传 `--data-dir` 可选择数据目录。运行 `prism-sidecar mcp-config` 输出实际可执行文件路径。Windows 文件名为 `prism-sidecar.exe`。详见[安装和接入说明](../docs/TRIAL.md#接入-agent)。以下示例适用于源码环境。

从 `python/` 运行 `uv run prism-mcp`。进程自行打开数据库，桌面应用可以关闭。仅测试时指定独立数据目录。若要读取 HTTP 侧的合成数据，两边要使用同一个测试目录。

```sh
uv run prism-mcp --data-dir /absolute/path/to/test-profile
```

[工具参考](../docs/REFERENCE.md)列出通用连接的 12 个工具与项目连接的 6 个工具。配置、使用和隐私边界见 [Skill 指南](../skills/prism-knowledge-base/README.md)。通用连接管理操作限于订阅和 Webhook。使用桌面生成的项目令牌与 `--project` 启动项目连接。新建空目录时 MCP 初始化空库，预置源由桌面服务初始化。

## 存储与检索

默认数据库是 `~/.prism/data.db`，可用 `PRISM_DATA_DIR` 指定数据目录。启动时自动执行[数据库迁移](../docs/ARCHITECTURE.md#数据-schema)。FTS5 全文搜索无需模型密钥。语义搜索依赖 MiniMax Embeddings 和 sqlite-vec，可通过 `GET /api/search/status` 检查可用性和待索引数量。

在 `python/` 下运行 `uv run ruff check .` 和 `uv run pytest -v`。跨层验证结果见 [README](../README.md#本地验证结果)，后续交付计划见 [Roadmap](../docs/ROADMAP.md)。
