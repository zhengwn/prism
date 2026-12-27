# Prism 服务版开发指南

Prism 由个人自托管。人通过 Web 阅读和修订 Markdown，获授权的 Agent 通过远程 MCP 维护有依据的文档和资料。以[产品定位](docs/PRODUCT.md)、[领域模型](docs/design/domain-model.md)和[当前计划](docs/PLAN-1.0.0.md)为准。只管理 Prism 自身的 Skill，不建立个人画像或会话记忆，不引入通用 Agent、订阅采集和生成式提炼。

## 边界

- 先检查工作区并保留用户改动。只做本次目标涉及的实现与验证。影响用户数据、兼容性或未确定产品范围时先说明并询问。
- 这是独立的 TypeScript 服务版。桌面版完整快照在本地分支 `legacy/desktop` 和标签 `desktop-v1.0.0-dev-20261225`，恢复见[归档说明](docs/DESKTOP-ARCHIVE.md)。旧版 Python、Tauri 及密钥管理规则保留在归档。不要在新服务启动时读取、升级或覆盖旧版数据和密钥。
- [当前架构](docs/ARCHITECTURE.md)记录真实行为，[设计文档](docs/design/server-architecture.md)描述目标。未实现或未验收的能力要明确标出。
- 默认只在本机隔离环境验证。对外部署、向外转发端口或开放远程知识访问前，须单独取得用户对目标环境和访问范围的明确授权。登录、权限或回环 HTTPS 测试通过不代表已获部署授权。
- 避免引入无用抽象和空包。新增 npm 依赖先征得用户同意，保留锁文件的最小必要变更。

## 实现

- 默认使用 Node 26 LTS，保留 Node 24 兼容测试。使用 pnpm workspace、严格 TypeScript，避免 any。API 用 Fastify。Web 与 MCP 共用 core 规则和 contracts 数据类型。数据访问放在 database。保持模块边界，不能让客户端自报身份或覆盖服务端权限。
- SQLite 为主存储。文档树动态继承，独立资料只在首次收录复制授权。写入验证基准版本和请求标识，提交、历史和必要索引保持一致。不得把正文、外部内容或 Skill 当作授权。
- Embedding 默认关闭。只支持部署者[显式配置的本机回环服务](docs/OPERATIONS.md#检索和本机向量化)。服务不可用时保留离线检索，禁止自动下载模型或改用外部 API。
- Web 用 React 函数组件、hooks、Vite、Tailwind 和 @/ 别名。所有可见文案、错误、空状态和无障碍标签通过 useLanguage() 的 t() 同步中英文。颜色使用 globals.css 和 Tailwind 映射的语义变量，浅色、深色、跟随系统都要可用。保持首屏主题脚本和 useTheme 一致。

## 按改动范围验证

在仓库根目录执行命令，使用临时目录和合成数据。首次安装或依赖变化时运行 `pnpm install --frozen-lockfile`。涉及多类改动时合并适用的检查，修复问题后重跑受影响的测试。交付时说明实测结果和未验证项。

| 改动范围 | 验证要求 |
| --- | --- |
| 仅修改文档 | 运行 `pnpm docs:check`，人工核对改动涉及的命令、版本和验收结论。若改了可执行示例，复验对应示例。 |
| 业务代码、测试、脚本或配置 | 运行 `pnpm check`，为行为变化补充回归测试。 |
| Web 或影响浏览器的接口 | 在代码检查基础上运行 `pnpm test:e2e`，按影响复验中英文、主题和窄屏。 |
| 数据库、存储或迁移 | 在 Node 26 和 24 下运行 `pnpm check`，补充隔离与失败路径测试。涉及迁移时，用旧版合成库验证先备份、显式升级、失败回滚和独立恢复。 |
| 认证、权限或数据外发 | 在 Node 26 和 24 下运行 `pnpm check`，补充隔离与失败路径测试，按影响核对越权拒绝、撤权、重试和外发范围。 |
| 依赖 | 运行 `pnpm check`、`pnpm licenses:refresh` 和 `pnpm licenses:check`，核对锁文件和许可清单差异。 |
| 容器 | 用独立 Compose 项目和临时卷核对配置、启动、重启、保留卷复建和端口暴露范围。 |

里程碑验收仍按[贡献指南](docs/CONTRIBUTING.md#每个里程碑的验收)执行完整双 Node 回归、文档与架构复核。

## 版本与交付

- 按[版本规则](docs/ROADMAP.md#版本规则)使用三段版本号。工程版本以[根清单](package.json)为准，只有用户明确要求升版时才同步更新根清单、工作区包、锁文件和相关文档。完成里程碑或合并代码不自动升版。
- 开发进度、待验收项或发布状态变化时，即使工程版本未变，也要同步对应计划、[路线图](docs/ROADMAP.md)、[中文 README](README.md) 和[英文 README](docs/README.en.md)。分别记录本机验证、真实客户端验收、远端 CI、打包和正式发布的实际状态。
- 从 `main` 建分支，不直接推送 `main`。除非明确授权，不自动提交、创建标签、推送、创建 PR 或发布。提交遵循 Conventional Commits。
- 禁止提交密钥、令牌、个人资料、真实数据库、导出、备份及 `.env` 文件。
