# Changelog · 版本变化

## Unreleased · 1.0.0 开发中

尚未正式发布。历史试用包请按[验收记录](docs/ACCEPTANCE.md)中的日期与校验值区分。

### Added · 新增

- Offline Markdown notes, optional supporting material and revision history. 随手记无需标题、来源或模型密钥。
- Article-backed knowledge units with exact passages and versioned comparisons. 引文可定位到原文，修订后可重新核验。
- Project-scoped MCP connections, task context and proposed edits. 按项目授权，分别审核入库和确认结论。
- Chinese and English walkthroughs with synthetic examples. 新增中英文介绍和示例截图。

### Changed · 调整

- Updated React and React DOM to 19.3.1, Vitest to 5.1.2 and LiteLLM to 1.113.4. 同步更新翻译、采集、桌面通知与打包依赖。源码开发请使用 Node.js 22.12 及以上的 22.x、24.x 或 26 及以上版本。

### Security · 安全

- Updated Tauri and the GTK dependency chain to use a patched GLib binding. Refreshed cookie handling, Python packaging and frontend tooling. 升级 Tauri 与 GTK 依赖链，更新 cookie、multidict、setuptools、i18next 及前端开发工具，修复中低危依赖告警。

- Patched high-severity advisories in Python services, React Router and frontend build dependencies. Source installs require Python 3.11.5 or newer for Soup Sieve 4. 更新 Python 服务、React Router 和前端构建工具的高危依赖。源码安装最低要求为 Python 3.11.5，桌面安装包仍自带运行时。

- Updated the locked Python runtime and frontend toolchain dependencies affected by critical advisories. 升级 AnyIO、Brotli、Certifi、Pillow 和 PyJWT，更新 Vite、Vitest 与 concurrently，移除旧测试线程池依赖。已安装的旧版桌面包需要重新构建或更新才能获得修复。

- Restrict desktop content sources, require a click before loading an external player and validate loopback hosts and browser origins. 桌面窗口限制脚本与网络来源，外部播放器改为点击后加载，本机接口检查主机与网页来源。
- Updated feedparser to 6.0.14 and replaced the legacy SGML dependency. 依赖许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

### Migration · 升级

Schema v15 and backup format v8. Keep a cold copy before upgrading. A restore replaces current data and revokes project connections. Older backup formats omit newer record types. 备份含明文资料，请先阅读[升级与恢复指南](docs/TRIAL.md)。
