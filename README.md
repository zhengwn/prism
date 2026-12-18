# Prism

[English](README.en.md) · [上手指南](docs/MANUAL.md) · [MCP 工具](docs/REFERENCE.md) · [参与开发](CONTRIBUTING.md) · [GPL-3.0-or-later](#license)

**Prism 是一个本地优先的个人知识库。** 在桌面上阅读订阅、记录经验、核对原文，再让获授权的 Agent 在下一次任务中查到可复用的方法。

例如，上次接口超时，为什么重试没有生成重复订单？在 Prism 里，你可以把做法、适用条件和原文引句放在一起。以后再查时，点一下就能回到支持这个结论的段落。

![Prism 知识库中的重试方法、适用条件与高亮原文](docs/screenshots/knowledge-zh.png)

**1.0.0 开发中，尚未正式发布。** 可以从源码运行。macOS ARM64、Windows x64 已通过托管环境安装和双向备份恢复测试，真实旧版 Windows 升级和干净设备迁移仍待验收。[版本变化](CHANGELOG.md) · [验收记录](docs/ACCEPTANCE.md)

## Quick Start

准备 Node.js（22.x 至少 22.12、24.x 或 26 及以上）、Python 3.11.5+、uv、Rust 1.95+ 和对应平台的 [Tauri 2 构建环境](https://v2.tauri.app/start/prerequisites/)。在仓库根目录运行以下命令。

```sh
npm ci
uv sync --project python --locked
npm run tauri:dev
```

开发模式启动桌面窗口、Vite（1420）和本机 Sidecar（8765）。首次安装依赖需要联网。使用已有资料库前，建议先备份整个数据目录。详见[安装与回退](docs/TRIAL.md)。

**先试一条离线记录。** 打开顶栏「随手记」，输入“打包后在没有开发工具的电脑上试运行”。保存后，在「知识库 → 私人记录 · 文章摘要」搜索“打包”，补充验证平台，再打开历史版本。全程不需要订阅或模型密钥。

## 从阅读到复用

| 想做的事 | 在 Prism 中操作 |
| --- | --- |
| 浏览今天的变化 | 订阅 RSS、博客、Hacker News、播客、arXiv、Bilibili、YouTube 或通过 RSS 桥接的 X，在简报对照同一事件的报道 |
| 核对一个结论 | 从文章提取带逐字引文的知识单元，记录适用条件、局限与冲突，按问题查证 |
| 积累个人经验 | 用 Markdown 写正文，按需补充项目、标签、失败尝试和验证结果。恢复历史内容会生成新版本 |
| 交给下一个 Agent | 授权项目连接，保留作者、验证范围与修订。修改建议由人审核，已入库的内容也可以尚未确认 |

![项目中的 Agent 任务记录，包含方法、验证结果与尚未验证的平台](docs/screenshots/project-zh.png)

截图由实际前端加载模拟数据生成，未使用个人资料。更多操作见[使用手册](docs/MANUAL.md)和[知识提炼与验收](docs/KNOWLEDGE.md)。

## 隐私与备份

| 操作 | 网络与费用 |
| --- | --- |
| 随手记、本地关键词检索、引文核对、修订、备份、项目 MCP 工具 | 可离线执行，Prism 不调用模型。外部客户端可能另行联网计费 |
| 同步、打开原文或加载视频 | 访问来源站点，无需模型密钥。私有来源可能要求自己的凭据 |
| 在线摘要和生成回答 | 需要已配置的模型供应商及授权，按供应商规则计费 |
| 向量索引与语义搜索 | 需要 MiniMax 密钥与本地向量扩展，生成向量可能收费 |
| Webhook | 配置并启用后向接收端发送数据，无需模型密钥 |

- 默认资料库为 `~/.prism/data.db`。数据库和 JSON 备份含明文资料。模型密钥由桌面端单独加密保存。请勿上传个人数据库、备份、密钥或客户端令牌。
- 首次启动会预置订阅。抓取会访问来源站点。视频播放器只在点击加载后连接第三方网站。在线提炼、向量化、生成问答和 Webhook 可在「设置 → 数据外发控制」分别关闭。
- 关闭语义检索和生成回答即可仅用本地关键词核对已有资料。已配置的模型可能按调用收费。具体外发范围见[隐私说明](docs/PRIVACY.md)。
- 在「设置 → 本地备份」导出 JSON。恢复会替换资料库、保存自动备份并撤销项目连接。新设备需重新授权。详见[备份范围](docs/ARCHITECTURE.md#本地备份)。

## Agent 接入（MCP）

[跟着示例试一次](docs/PROJECT_EXAMPLE.md) · 让客户端 A 记录打包故障，客户端 B 按任务查到方法与未测平台。你可以审阅建议、纠正记录，再撤销连接。

**项目连接**　在桌面「设置 → 集成 → 项目连接」选择项目和只读、审核后入库或直接新增权限。将仅显示一次的配置保存到可信客户端。在「知识库 → Agent 记录」刷新，查看作者、任务、验证范围和限制，分别操作入库与确认。另一个获授权的客户端可以用 `prism_get_context` 查找同项目的经验，用 `prism_get_knowledge` 核对指定版本。勾选「允许提出修改建议」后，连接可以用 `prism_update_knowledge` 提交建议，由人决定是否采纳。撤销对下一次调用生效。详见[使用手册](docs/MANUAL.md#项目连接)。

**通用连接**　以下配置允许访问文章与引文知识单元、管理订阅和 Webhook。只需要项目访问时请勿添加。已安装的 macOS 应用可直接启动 stdio 服务，无需安装开发工具。Windows 也使用相同的 `mcp` 参数，路径见[试用指南](./docs/TRIAL.md#接入-agent)。

```sh
claude mcp add prism -- /Applications/Prism.app/Contents/MacOS/prism-sidecar mcp
```

从源码运行则使用以下命令。

```bash
claude mcp add prism -- uv --directory /path/to/prism/python run prism-mcp
```

通用连接的 12 个工具中有 8 个读取工具和 4 个管理工具。可用 `prism_evidence` 查证、`prism_daily_brief` 读简报、`prism_search` 搜文章。管理操作限于添加或启停订阅、注册或启停 Webhook。连接前确认客户端可信，它可能将查询结果发送给自己的模型。详见[工具参考](docs/REFERENCE.md)和[Skill 使用说明](skills/prism-knowledge-base/README.md)。

## 构建桌面试用包

在目标平台的原生开发环境中运行对应命令。构建后打开 `release/v1.0.0/index.html` 查看本机生成的包及校验值。重复构建同版本时请另存需要保留的产物，核对同一批次的 SHA-256。打包会生成用户文档、OpenAPI 与 MCP 工具参数文件、校验值和本地下载页。冻结程序使用同一套 [PyInstaller 配置](./scripts/freeze_sidecar.py)，安装包通过 Tauri 的 `externalBin` 携带 HTTP 与 stdio 运行时，旁边生成 SHA-256 校验文件。

| 目标 | 命令 | 产物目录 | 本轮状态 |
| --- | --- | --- | --- |
| macOS ARM64 | `npm run package:mac` | `src-tauri/target/release/bundle/dmg/` | 1.0.0 本机试用构建 |
| Windows x64 | `npm run package:windows` | `src-tauri/target/release/bundle/nsis/` | 托管环境已通过，旧版升级待验收 |

[Desktop trial 工作流](./.github/workflows/desktop-trial.yml)包含安装、正式壳启动、原生 WebView、独立 MCP 和双向备份迁移测试。它与浏览器模拟测试分开执行。安装包仅供试用。

---

## 项目结构

React 与 TypeScript 负责桌面交互。Tauri 2 负责窗口、进程和密钥。Python Sidecar 提供本机 HTTP、MCP、采集与检索服务，数据保存在 SQLite。参见[系统架构](docs/ARCHITECTURE.md)。

| 路径 | 用途 |
| --- | --- |
| [src](src/) | 桌面页面、共享组件、状态、HTTP 客户端、类型与中英文文案 |
| [src-tauri](src-tauri/) | Rust 桌面壳、原生 IPC、本机密钥库、进程管理与打包配置 |
| [python](python/README.md) | HTTP、MCP、采集与提炼、知识、问答及存储 |
| [e2e](e2e/README.md) | 浏览器测试和模拟后端 |
| [scripts](scripts/) | 打包、接口生成、下载页、原生与迁移验收 |
| [docs](docs/README.md) | 产品、使用、设计、接口与版本验收文档 |
| [skills](skills/prism-knowledge-base/) | MCP 客户端配套指引和配置示例 |

## 路线

1.0.0 已实现自由记录、Agent 写入和跨 Agent 复用，正在进行稳定版验收。后续按优先级推进每日资讯、内容辨析和多种资料输入。开发阶段不单独升版。详见[路线图](docs/ROADMAP.md)及[历史交付记录](docs/ROADMAP.md#历史交付记录)。

## 开发

[贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [文档目录](docs/README.md) · [产品定位](docs/PRODUCT.md)

从仓库根目录运行 `npm run docs:check`、`npm run lint`、`npm run build`、`(cd python && uv run ruff check .)` 和 `(cd src-tauri && cargo check --all-targets)`。单独运行 Sidecar 冒烟测试使用 `npm run smoke`。

### 清理构建缓存

退出本项目的调试应用并等待构建结束。在仓库根目录运行 `npm run clean:build` 预览，运行 `npm run clean:build -- --apply` 执行。建议在一轮打包和验收结束后清理，下次编译会较慢。脚本按当前仓库的固定路径清理 Rust 编译产物、PyInstaller 中间文件和临时验收用的 Prism.app 副本。体积按文件逻辑大小估算，硬链接或共享磁盘块可能让实际释放量更小。

保留源码、Git、依赖环境、桌面安装包、历史下载页、验收报告和资料库。脚本不会自动轮换归档或跟随符号链接。可用 `node --test scripts/check-clean-build.mjs` 在临时仓库复验清理边界。

## 本地验证结果

2026-12-18 的 macOS ARM64 目录版试用包（SHA-256 前八位 `20513f09`）通过 **666 项测试**，包括 Python 484 项、前端 97 项、Rust 26 项、Chromium 59 项。三次正式应用启动到本地服务就绪的中位数为 0.626 秒。镜像约 93.6 MiB，安装后约 224 MiB，须保留完整应用目录。测量条件、签名与迁移结果见[验收记录](docs/ACCEPTANCE.md)。

2026-12-18 的 macOS ARM64 后台启动修复批次（源码 `85fbd9b`，本机试用包 SHA-256 前八位 `8150b7b6`）通过 **642 项测试**，包括 Python 483 项、前端 97 项、Rust 26 项、Chromium 36 项。安装包使用本地临时签名，未公证。构建差异、原生验收和未验证范围见[验收记录](docs/ACCEPTANCE.md)。

2026-12-16 的 macOS ARM64 安全加固批次（SHA-256 前八位 `24844a6c`）通过 **640 项测试**，包括 Python 483 项、前端 97 项、Rust 26 项、Chromium 34 项。正式壳启停、原生 WebView、MCP 与迁移另行验证。历史构建与 GitHub Actions 结果见[验收记录](docs/ACCEPTANCE.md)。

## License

Copyright © 2026 Prism contributors

Prism 采用 **GNU General Public License v3.0 or later**（SPDX 标识 `GPL-3.0-or-later`）。你可以选择按自由软件基金会发布的 GNU GPL 第 3 版或任何后续版本使用、修改和再分发本项目。许可涵盖 Prism 自有的前端、Tauri 桌面壳、Python Sidecar 和 MCP 服务。

Prism is free software. You may redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

Prism is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY, including the implied warranties of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the [GNU General Public License](LICENSE) for details.

- [LICENSE](LICENSE) 收录 GNU GPL 第 3 版完整英文原文。分发安装包时，请同时提供匹配该构建的完整对应源码、构建脚本及许可声明。
- [第三方软件声明](THIRD_PARTY_NOTICES.md)与[许可及署名汇编](THIRD_PARTY_LICENSES.txt)列明依赖的版本、来源和授权，包括随 Sidecar 打包的 `bilibili-api-python`。
- 该软件许可不改变个人笔记、订阅文章、字幕、模型输出或其他资料的权利归属。数据处理方式见[隐私说明](docs/PRIVACY.md)。
