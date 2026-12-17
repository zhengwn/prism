# Prism 文档目录

当前目标为 **1.0.0，开发中**。最近的历史候选包是 1.0.0-rc.7。安装前请按文件名和 SHA-256 核对具体构建，版本号不表示已经正式发布。

## 我想使用 Prism

| 想做的事 | 从哪里开始 |
| --- | --- |
| 安装、更新、迁移或回退 | [试用指南](TRIAL.md) · [验收记录](ACCEPTANCE.md) |
| 阅读 AI 资讯、保存经验、核对出处 | [使用手册](MANUAL.md) · [知识提炼与验收](KNOWLEDGE.md) |
| 在两个客户端间复用经验 | [中文实例与英文步骤](PROJECT_EXAMPLE.md) |
| 让 Agent 查证已有知识 | [MCP 接入](TRIAL.md#接入-agent) · [接口参考](REFERENCE.md) · [Skill 安装](../skills/prism-knowledge-base/README.md) |
| 了解哪些数据会离开设备 | [隐私说明](PRIVACY.md) · [服务条款草案](TERMS.md) |
| 了解这次构建与上次的差异 | [开发版说明](RELEASE.md) · [本地实测](../README.md#本地验证结果) |

## 我想了解方向或参与开发

| 问题 | 维护位置 |
| --- | --- |
| 怎样参与开发或报告问题？ | [贡献指南](../CONTRIBUTING.md) · [安全报告](../SECURITY.md) · [变更记录](../CHANGELOG.md) |
| Prism 和 Personal Agent 如何分工？ | [产品定位](PRODUCT.md) |
| 下一步做什么，哪些能力还在规划？ | [路线图与版本规则](ROADMAP.md) · [目标架构](design/knowledge-base.md) |
| 当前实现如何运行？ | [架构与数据契约](ARCHITECTURE.md) · [后端开发](../python/README.md) |
| 如何开发和测试？ | [开发指南](../AGENTS.md) · [浏览器测试](../e2e/README.md) · [原生验收](TRIAL.md#开发者复验) |
| 软件与依赖采用哪些许可？ | [项目许可](../README.md#license) · [第三方软件声明](../THIRD_PARTY_NOTICES.md) · [依赖许可索引与原文](../THIRD_PARTY_LICENSES.txt) |
| 如何维护品牌和图标？ | [品牌指南](../BRAND.md) · [图标母版](../assets/logos/README.md) |

## 历史资料

[早期供应商设计](v0.2a/providers-design.md)、[抓取重试与限速设计](design/retry-and-rate-limit.md)、[YouTube 采集设计](design/youtube-fetcher.md)保留当时的方案与约束。当前规则以架构文档和实现为准。

## 维护方式

从 Git 工作区或解压的源码根目录运行 `npm run docs:check`，检查版本、Markdown 相对链接、标题锚点、代码围栏、HTTP 路由及 MCP 工具清单。检查不访问外部链接。

运行 `npm run reference`，校验三段版本号并生成 OpenAPI 与 MCP 工具定义。随包交付的源文件是 `MANUAL.md`、`TRIAL.md`、`REFERENCE.md`、`RELEASE.md`、`PRIVACY.md` 和 `TERMS.md`。这些文件之间使用相对文档链接，避免依赖仓库专有路径。不要手改构建目录中的副本。

新增功能时分别更新使用方法、当前契约与对应验收。目标架构只写规划。历史验收按构建版本和校验值留存，不把旧结果当成新构建的验证。


## 维护许可证与第三方声明

- 项目授权为 `GPL-3.0-or-later`。根目录 LICENSE 使用 [GNU 标准原文](https://www.gnu.org/licenses/gpl-3.0.txt)，后续版本选择权写在 README 和软件清单中。保留各上游项目的许可和署名。
- 更新依赖时按包名和锁定版本核对上游发行文件，优先使用随包的 LICENSE、COPYING、NOTICE 和版权文件。对本机未安装的包，核对归档与锁文件中的校验值后再提取。不要用同名许可证模板覆盖已有署名或额外声明。
- 更新 `THIRD_PARTY_LICENSES.txt` 的索引行和引用文本。文本使用 UTF-8、LF 换行，去掉行末空白及首尾空行，以 SHA-256 的前 12 位作为编号。多个包可以引用同一份文本。某包仅声明许可类别时，在 `THIRD_PARTY_NOTICES.md` 说明资料来源和待确认项。
- `npm run docs:check` 和 `npm run reference` 调用[许可一致性检查](../scripts/check_licenses.py)，核对标准原文、清单、锁定版本和文本编号。检查不会联网，也不能判定上游条款是否兼容。重新打包后用[安装包检查](../scripts/check_install.py)核对资源目录，用 `npm run test:download` 核对离线页面。发布前还应另行核对实际平台的运行时、随附原生库和对应源码下载方式。
