# Contributing · 参与开发

从 [0.1.0 计划](PLAN-0.1.0.md)和[当前实现](ARCHITECTURE.md)开始。开发规范见 [AGENTS.md](../AGENTS.md)。请用虚构数据复验，安全问题按[安全报告](SECURITY.md)私下处理。

Use Node 26 LTS and pnpm 11.21.0. CI covers Node 26 and 24 for compatibility. Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm licenses:check`, `pnpm exec playwright install chromium` and `pnpm test:e2e` from the root. Use temporary data directories. Include validation, changes to permissions and migration implications in the PR.

在仓库根目录运行 `pnpm lint`。用 VS Code 打开整个仓库时，工作区设置会为 ESLint 扩展指定[规则文件](../config/eslint.config.js)。其他编辑器可将 ESLint 工作目录设为仓库根目录，并指定 `--config config/eslint.config.js`。

修改依赖前请先讨论。更新依赖时一并运行 `pnpm licenses:refresh` 并核对[第三方声明](licenses/THIRD_PARTY_NOTICES.md)。当前开发分支基于 main 独立重建，旧版维护请从[归档](DESKTOP-ARCHIVE.md)恢复独立工作树。
