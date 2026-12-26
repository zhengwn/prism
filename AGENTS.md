# Prism 服务版开发指南

Prism 由个人自托管。人通过 Web 阅读和修订 Markdown，获授权的 Agent 通过远程 MCP 维护有依据的文档和资料。以[产品定位](docs/PRODUCT.md)、[领域模型](docs/design/domain-model.md)和[当前计划](docs/PLAN-0.1.0.md)为准。只管理 Prism 自身的 Skill，不建立个人画像或会话记忆，不引入通用 Agent、订阅采集和生成式提炼。

## 边界

- 先检查工作区并保留用户改动。只做本次目标涉及的实现与验证。影响用户数据、兼容性或未确定产品范围时先说明并询问。
- 这是独立的 TypeScript 服务版。桌面版完整快照在本地分支 `legacy/desktop` 和标签 `desktop-v1.0.0-dev-20261225`，恢复见[归档说明](docs/DESKTOP-ARCHIVE.md)。旧版 Python、Tauri 及密钥管理规则保留在归档。不要在新服务启动时读取、升级或覆盖旧版数据和密钥。
- [当前架构](docs/ARCHITECTURE.md)记录真实行为。[设计文档](docs/design/server-architecture.md)描述目标，不将未开发功能描述为已经可用。首版登录和权限未完成之前保持仅本机可用，不开放远程知识访问。
- 避免引入无用抽象和空包。新增 npm 依赖先征得用户同意，保留锁文件的最小必要变更。按[规则](docs/ROADMAP.md#版本规则)使用三段版本号，不为单次修改自动升版。

## 实现

- 默认使用 Node 26 LTS，保留 Node 24 兼容测试。使用 pnpm workspace、严格 TypeScript，避免 any。API 用 Fastify。Web 与 MCP 共用 core 规则和 contracts 数据类型。数据访问放在 database。保持模块边界，不能让客户端自报身份或覆盖服务端权限。
- SQLite 为主存储。文档树动态继承，独立资料只在首次收录复制授权。写入验证基准版本和请求标识，提交、历史和必要索引保持一致。不得把正文、外部内容或 Skill 当作授权。外部 Embedding 必须显式启用，禁止静默联网降级。
- Web 用 React 函数组件、hooks、Vite、Tailwind 和 @/ 别名。所有可见文案、错误、空状态和无障碍标签通过 useLanguage() 的 t() 同步中英文。颜色使用 globals.css 和 Tailwind 映射的语义变量，浅色、深色、跟随系统都要可用。保持首屏主题脚本和 useTheme 一致。
- 测试使用临时目录和合成数据。禁止提交密钥、令牌、个人资料、真实数据库、导出、备份及 .env 文件。修改认证、数据或外发策略必须补充隔离与失败路径测试。
- 从根目录运行 `pnpm install --frozen-lockfile`、`pnpm check`。浏览器路径运行 `pnpm test:e2e`，容器变更核对 Compose 配置、启动和重启。涉及依赖须运行 `pnpm licenses:refresh` 和 `pnpm licenses:check`。同步必要的文档与测试，交付时说明未验证项。
- 从 main 建分支，不直接推送 main。除非明确授权，不自动提交、创建标签、推送、创建 PR 或发布。提交遵循 Conventional Commits。区分本机验证、CI、打包和发布。
