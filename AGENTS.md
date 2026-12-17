# Prism 开发指南

Prism 是本地优先的个人知识底座，人通过日常应用使用，Agent 通过 MCP 接入。以[产品定位](docs/PRODUCT.md)为准，主动权归用户，个人画像、计划和任务执行交给 Personal Agent。做产品取舍时，优先考虑数据可靠性、来源可追溯性和长期复用价值。

## 工作方式

- 先检查工作区和相关实现，保留用户已有改动。围绕本次目标完成实现、验证和必要的文档更新，避免无关重构。
- 在下述边界内自行选择实现和测试方案。局部、可逆的技术选择可直接推进。遇到影响用户数据、兼容性或产品范围且无法从现有约定判断的取舍时，说明影响并询问。
- [Roadmap](./docs/ROADMAP.md) 给出版本优先级和验收场景。按请求选取对应条目，未来规划不自动扩大当前任务范围。
- [架构文档](./docs/ARCHITECTURE.md) 维护进程边界、数据流、数据库和 API 契约。[README](./README.md) 维护使用方式、项目结构和[实测结果](./README.md#本地验证结果)。发现描述与代码不符时，先区分实现缺陷与过期文档，按本次改动同步相关部分。
- 交付时说明结果、实际验证范围和未验证项。区分本地实现、已打包和已发布。

## 架构与数据

- **Python 优先。** 业务逻辑放在 `python/prism_sidecar/`。路由在 `app.py`，任务编排在 `pipeline/`，抓取和提炼在 `fetchers/`、`distillers/`，存储在 `store/`。搜索、调度、业务设置和 MCP 也归 Python。
- **Rust 只负责三类工作。** Tauri 2 桌面壳、Sidecar 生命周期与环境注入、密钥存储与相关 IPC。不要用 Tauri 命令或新 Rust crate 包装可由 Sidecar 完成的业务。确需超出这三类职责时先征得用户同意。
- **前端**负责交互和展示。通过 `src/lib/api.ts` 调用 Sidecar。共享字段同时更新 Python Pydantic 模型与 `src/types/index.ts`，保持 camelCase 响应和现有查询参数兼容。
- **数据变更**沿用 `db.py` 的迁移机制和 `store/_tx.py` 的写事务。验证新库初始化与旧库升级，保留用户数据。修改同步时区分抓取、入库和提炼失败，检查部分成功、重试去重和首次回溯窗口。
- Python 3.11.5+ 使用类型注解和 Pydantic v2 数据模型。Rust 使用 edition 2021、Rust 1.95+ 和现有 `tauri::Builder` 模式。

## 前端约定

- TypeScript 严格模式，确需 `any` 时写明原因。React 使用函数组件和 hooks。沿用 `@/` 路径别名、Tailwind 和 `cn()`，不引入 CSS-in-JS。
- `src/components/ui/` 放基础组件，优先使用 `forwardRef`。`src/components/layout/` 放共享组合组件。页面专属模块可沿用 `src/pages/settings/` 等就近组织方式。
- **中英文同步。** 所有界面文案，包括提示、错误、空状态和无障碍标签，使用 `useLanguage()` 的 `t()`。同次改动补齐 `src/i18n/en.json` 和 `zh.json`。Prism 品牌名、快捷键等短技术符号除外。文章、摘要和用户标签按内容数据展示。新增语言按 `src/i18n/index.ts` 的清单操作。
- **浅色、深色和跟随系统都要可用。** 使用语义颜色，禁止硬编码十六进制、原始 HSL 或仅适配单一主题的 `dark:`、`light:` 类。新颜色同时定义在 `src/styles/globals.css` 的 `:root` 和 `.dark` 中，并映射到 `tailwind.config.js`。
- 修改主题解析时保持 `index.html` 首屏脚本与 `src/lib/theme.ts` 一致。新增模式时同步更新 `Theme`、`useTheme`、系统主题监听和设置页选项。

## 安全边界

- Sidecar 只监听 `127.0.0.1`，默认端口 8765。保留桌面实例的令牌校验、Tauri/Vite CORS 白名单和最小化的 WebView 权限。
- 订阅和条目默认存放在 `~/.prism/data.db`。测试使用隔离目录。涉及在线提炼、向量化或 Webhook 时，明确哪些内容会发往外部，保留现有签名与地址校验。
- 密钥由 Rust 的 `keystore.rs` 和 `secrets.rs` 管理。保留 AES-256-GCM 加密、Unix 文件权限 0600，以及启动 Sidecar 前的一次性、幂等钥匙串迁移。Sidecar 只从环境变量取密钥，不读取密钥库。
- 默认读取仅返回配置状态、末四位和长度等元数据。仅允许用户主动点击显示密钥时调用 `reveal_llm_key`。不要在日志、测试样本或 Git 中暴露密钥，不提交 `.env*`、`secrets/`、`*.pem`、`*.key`。
- `POST /api/settings/llm` 必须拒绝显式传入的 `apiKey` 或 `api_key`，包括空值。保留模型的 `exclude=True` 和路由的 `model_fields_set` 检查。桌面保存供应商或密钥后，由 Tauri 重启 Sidecar 并重新注入环境变量。

## 修改模型供应商时

- 新增供应商时继承 `LitellmDistiller`，同步更新 `distillers/registry.py` 的 `PROVIDERS`、`settings.py` 的 `PROVIDER_SCHEMAS` 和 `_PROVIDER_ENV_KEY`，以及 Rust 的 `KNOWN_PROVIDERS`、`get_provider_schema` 和环境注入逻辑。补齐设置页、中英文文案和测试。
- 保持桌面设置在 Sidecar 停止时仍能读取供应商元数据。浏览器通过 `GET /api/settings/providers` 读取。检查当前供应商使用 `settings.is_provider_configured(provider)`。
- 用户输入产品模型名，路由前缀在适配器内部处理，避免重复添加。MiniMax 通过 `openai/` 兼容适配器调用。保留 `env_key_var=None` 的免密钥路径，向 LiteLLM 传 `api_key=None`。

## 开发与验证

从仓库根目录运行。安装已有依赖用 `npm install` 和 `(cd python && uv sync)`。新增 npm 或 Python 依赖前先询问用户，不零散引入 `@radix-ui/*`。不要重排锁文件，只保留必要变更。

| 场景 | 命令或检查 |
| --- | --- |
| 桌面开发 | `npm run tauri:dev` 启动 Tauri、Vite（1420）和 Sidecar。仅在本项目残留进程导致启动失败时用 `npm run dev:clean` |
| 后端开发 | `npm run sidecar:dev` 单独启动。健康检查用 `curl http://127.0.0.1:8765/health` |
| Python | `(cd python && uv run ruff check . && uv run pytest -q)` |
| 文档 | `npm run docs:check` 检查本地链接、版本、路由和工具清单。发布前额外验证离线下载页 |
| 前端 | `npm run lint`、`npm test`、`npm run build`（包含 `tsc -b` 和 Vite 构建） |
| Rust | `(cd src-tauri && cargo check --all-targets && cargo test --locked)` |
| 浏览器交互 | `npm run test:e2e` 使用模拟 Sidecar，不覆盖 Tauri 原生 WebView 和 IPC |
| 真实采集 | `npm run smoke` 或 Windows 的 `pwsh -File scripts/smoke.ps1`。脚本自行启动服务并联网，确保端口空闲，且 `PRISM_DATA_DIR` 未设置或指向临时目录 |
| 打包 | `npm run tauri:build` 仅构建桌面壳和前端。`npm run package:mac` 和 `npm run package:windows` 分别在对应平台冻结并打包 |
| 原生验收 | 先构建对应平台的安装包，再运行 `npm run test:package`、`npm run test:native`。使用隔离目录，详见[试用指南](./docs/TRIAL.md#开发者复验) |

- 按改动风险选取验证。纯文档改动检查事实、链接和格式。修复缺陷时优先用回归测试复现。跨层改动检查两侧契约与用户路径。版本验收对照 [CI](./.github/workflows/ci.yml) 和对应 Roadmap 条目。
- 修改抓取或同步管线时，至少保留一个真实抓取器走完整管线的测试，可模拟网络响应，避免只用假抓取器漏掉签名不匹配。
- 涉及原生能力时，针对性验证启动、重启、密钥存取或退出清理。无法验证的路径明确列出。

## 版本与文档

- 按[版本规则](docs/ROADMAP.md#版本规则)使用三段数字。开发任务与交付阶段不自动改版本。保留旧构建的原版本、日期与校验值。
- 明确升版时同步 npm、Python、Cargo、Tauri 清单及对应锁文件、随包 Skill 和六份试用文档。运行 `npm run reference` 校验版本并生成接口。文档分工见[目录](docs/README.md)。

## Git 与交付

- 日常开发和验证不自动提交、推送、创建 PR 或发布。用户要求交付到 Git 时，在授权范围内执行。
- 新分支从 `main` 创建，禁止直接推送到 `main`。每个 PR 聚焦一个逻辑改动。提交使用 Conventional Commits，常用 `feat:`、`fix:`、`docs:`、`refactor:`、`chore:`、`test:`。
- 创建 PR 前通过 `cargo check`、`tsc -b` 和 `vite build`，使用 `gh pr create`。未经用户明确要求，不修改 `tauri.conf.json` 的 `productName` 或 `identifier`。
