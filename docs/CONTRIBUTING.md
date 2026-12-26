# Contributing · 参与开发

从 [1.0.0 计划](PLAN-1.0.0.md)和[当前实现](ARCHITECTURE.md)开始。开发规范见 [AGENTS.md](../AGENTS.md)。请用虚构数据复验，安全问题按[安全报告](SECURITY.md)私下处理。

Use Node 26 LTS and pnpm 12.31.0. CI covers Node 26 and 24 for compatibility. Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm licenses:check`, `pnpm exec playwright install chromium` and `pnpm test:e2e` from the root. Use temporary data directories. Include validation, changes to permissions and migration implications in the PR.

在仓库根目录运行 `pnpm lint`。用 VS Code 打开整个仓库时，工作区设置会为 ESLint 扩展指定[规则文件](../config/eslint.config.js)。其他编辑器可将 ESLint 工作目录设为仓库根目录，并指定 `--config config/eslint.config.js`。

`pnpm check` 的文档检查阶段也会执行[架构边界检查](../scripts/check-architecture.mjs)，可用 `node scripts/check-architecture.mjs` 单独运行。检查覆盖各工作区的运行时依赖声明和 `src` 下 TypeScript 源码中使用字面量的导入与再导出。跨包只用工作区公开入口。Web 只引用 contracts 和无 Node 依赖的 markdown，database 可调用同一解析包构建和校验修订索引，MCP 通过 core 访问业务，SQLite 限于 database，Fastify 限于 server。新增模块或改变依赖方向时，对照[架构设计](design/server-architecture.md)核实规则，并同步[实现文档](ARCHITECTURE.md)。

修改依赖前请先讨论。更新依赖时一并运行 `pnpm licenses:refresh` 并核对[第三方声明](licenses/THIRD_PARTY_NOTICES.md)。当前开发分支基于 main 独立重建，旧版维护请从[归档](DESKTOP-ARCHIVE.md)恢复独立工作树。

## 每个里程碑的验收

1. 逐项核对[路线图](ROADMAP.md)、版本计划和[核心场景](SCENARIOS.md)。在对应计划记录可重复的命令、隔离数据、实际结果和未验证项。未通过的条件继续保留，尤其区分本机模拟、真实客户端、远端 CI 和正式发布。
2. 从实现反查[架构](ARCHITECTURE.md)、中英文运行说明、维护与安全说明。检查新增接口、授权、数据迁移、错误行为和外发路径。自动检查能发现过期的计划链接、Schema 号、翻译参数、未注册的接口和文档工具清单差异，仍需人工核对行为与设计。
3. 分别在 Node 26、24 执行上面的冻结安装、检查和浏览器测试。涉及存储时用前版合成库复验升级、失败回滚、历史、重放和隔离恢复。涉及容器时使用独立 Compose 项目和新卷验证配置、启动、重启和重建。记下镜像标识及服务暴露范围。
4. 复查依赖和模块边界，处理发现的问题并重跑受影响的测试。版本验收记录与提交、升版、发布分别处理。
