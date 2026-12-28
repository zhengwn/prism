# Contributing · 参与开发

从 [1.0.0 稳定交付评估](PLAN-1.0.0.md)和[当前实现](ARCHITECTURE.md)开始。开发规范见 [AGENTS.md](../AGENTS.md)。请用虚构数据复验，安全问题按[安全报告](SECURITY.md)私下处理。

Use Node 26 LTS and pnpm 12.31.0. The [CI workflow](../.github/workflows/ci.yml) is configured for Node 26 and 24. For routine changes, follow the [checks by scope](../AGENTS.md#按改动范围验证). For documentation alone, run `pnpm docs:check` and verify the affected instructions and examples. A full milestone review includes both Node versions. Use temporary data directories and synthetic data. Describe verification, permission changes and migration implications in the PR.

[安装向导回归](../tests/integration/ubuntu-lifecycle.test.ts)使用 Python 3.9 及以上版本的标准库 `pty` 模拟独立的 Unix 终端。运行该测试时需可用的 `python3` 和伪终端。服务器上的安装脚本不依赖 Python。

在仓库根目录运行 `pnpm lint`。用 VS Code 打开整个仓库时，工作区设置会为 ESLint 扩展指定[规则文件](../config/eslint.config.js)。其他编辑器可将 ESLint 工作目录设为仓库根目录，并指定 `--config config/eslint.config.js`。

`pnpm check` 的文档检查阶段也会执行[架构边界检查](../scripts/check-architecture.mjs)，可用 `node scripts/check-architecture.mjs` 单独运行。检查覆盖各工作区的运行时依赖声明和 `src` 下的 TypeScript 源码。导入、类型导入、再导出、动态导入及常规 `require`、`require.resolve` 和 `createRequire` 调用使用字面量模块路径。检查会解析本地模块路径、别名和常规模块加载器的声明，区分同名局部参数。Core 可读取自身的 `package.json`。检查不对运行时生成的代码求值。跨包只用工作区公开入口。Web 只引用 contracts 和无 Node 依赖的 markdown，database 可调用同一解析包构建和校验修订索引，MCP 通过 core 访问业务，SQLite 限于 database，Fastify 限于 server。新增模块或改变依赖方向时，对照[架构设计](design/server-architecture.md)核实规则，并同步[实现文档](ARCHITECTURE.md)。

Core 内部禁止循环依赖，包括只涉及类型的环。业务模块不得反向导入 `index.ts`、`library.ts` 或兼容入口 `documents.ts`。新增服务在 [library.ts](../packages/core/src/library.ts) 装配，按实际用途声明存储接口。入口和依赖方向见[当前实现](ARCHITECTURE.md#core-服务装配与依赖边界)。改动检查规则时，在[架构测试](../tests/integration/architecture.test.ts)中加入能通过及应失败的临时工作区样例。

修改依赖前请先讨论，新增 npm 依赖须先征得用户同意。更新依赖时运行 `pnpm licenses:refresh` 和 `pnpm licenses:check`，核对[第三方声明](licenses/THIRD_PARTY_NOTICES.md)。服务版优先复用当前工作分支，同轮验收和发布不按批次重复建分支。旧版维护请从[归档](DESKTOP-ARCHIVE.md)恢复独立工作树。

## 每个里程碑的验收

同步[中文首页](../README.md)和[英文首页](README.en.md)时，开发进度看[路线图](ROADMAP.md)和各计划的验收项，发布状态看稳定交付评估与实际发布记录，工程版本取自[根清单](../package.json)。即使工程版本未变，里程碑和待验收项变化时也要更新两份首页。

`pnpm docs:check` 核对两份首页开头的包版本链接、里程碑编号和计划链接。仍须人工确认验收结论和发布措辞，并按对应提交的实际运行结果记录远端 CI。

1. 逐项核对[路线图](ROADMAP.md)、版本计划和[核心场景](SCENARIOS.md)。在对应计划记录可重复的命令、隔离数据、实际结果和未验证项。未通过的条件继续保留，尤其区分本机模拟、真实客户端、远端 CI 和正式发布。
2. 从实现反查[架构](ARCHITECTURE.md)、中英文运行说明、维护与安全说明。检查新增接口、授权、数据迁移、错误行为和外发路径。自动检查能发现过期的计划链接、Schema 号、翻译参数、未注册的接口和文档工具清单差异，仍需人工核对行为与设计。
3. 在 Node 26 和 24 下分别从根目录运行 `pnpm install --frozen-lockfile`、`pnpm check`、`pnpm licenses:check` 和 `pnpm test:e2e`。首次运行浏览器测试前用 `pnpm exec playwright install chromium` 安装 Chromium。
4. 涉及存储时用前版合成库复验升级、失败回滚、历史、重放和隔离恢复。涉及容器时使用独立 Compose 项目和新卷验证配置、启动、重启和保留卷复建。记下镜像标识及服务暴露范围。
5. 复查依赖和模块边界，处理发现的问题并重跑受影响的测试。版本验收记录与提交、升版、发布分别处理。实际对外部署和开放远程访问须按[授权边界](../AGENTS.md#需要用户决定的事)确认环境与范围。已授权的预发布流程内不重复确认分支、标签和上传步骤。

跨引擎回归可单独使用 [Firefox 和 WebKit 配置](../tests/playwright.compat.config.ts)。[发布前专项验收](RELEASE-ACCEPTANCE.md#复验入口与边界)记录了运行命令、平台限制与持续读写的复验方式。
