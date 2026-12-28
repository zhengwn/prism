# Prism 文档目录

**[Prism v0.9.1 体验版](https://github.com/zhengwn/prism/releases/tag/v0.9.1)** 支持通过 [Ubuntu 安装向导](DEPLOY-VERIFY.md#交互安装)部署 Web 和远程 MCP。服务版已完成 [0.9.0 本机协作验证](PLAN-0.9.0.md)，本版变更见 [0.9.1 修正与验收](PLAN-0.9.1.md)。[1.0.0 稳定交付评估](PLAN-1.0.0.md)仍待真实跨厂商交接验收。

初次使用请看[运行说明](../README.md)，再跟着[上手教程](USER-GUIDE.md)写一篇有依据的项目复盘。核对已实现功能请看[当前架构](ARCHITECTURE.md)，逐项验收记录见[路线图](ROADMAP.md)。桌面版的源码、测试和安装资料见[归档与恢复](DESKTOP-ARCHIVE.md)。

## 产品与设计

[English](README.en.md) · [更新日志](CHANGELOG.md) · [升级、备份与恢复](OPERATIONS.md) · [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md) · [第三方许可](licenses/THIRD_PARTY_NOTICES.md) · [品牌资料](../assets/BRAND.md)

| 想了解什么 | 文档 |
| --- | --- |
| 在 Ubuntu 上安装体验版 | [Docker、HTTPS、OAuth 与远程 MCP](DEPLOY-VERIFY.md) · [从 v0.9.0 迁移](DEPLOY-VERIFY.md#从旧版本迁移) · [从旧验证包迁移](DEPLOY-VERIFY.md#从旧验证包迁移) |
| 1.0.0 稳定交付评估的结果与待验项 | [本机专项验收](RELEASE-ACCEPTANCE.md) · [真实跨厂商交接要求](PLAN-1.0.0.md#外部验收记录要求) |
| 产品边界、首要验收和后续目标 | [产品定位](PRODUCT.md) · [使用场景](SCENARIOS.md) · [路线图](ROADMAP.md) |
| Web 与 MCP 如何共用业务逻辑 | [Core 服务装配与依赖边界](ARCHITECTURE.md#core-服务装配与依赖边界) · [目标架构](design/server-architecture.md) |
| 文档权限、资料快照和关联规则 | [领域模型](design/domain-model.md) |
| 确认可恢复时间、检查备份和磁盘余量 | [备份与巡检配置](OPERATIONS.md#自动备份与巡检) · [本机演练](PLAN-1.0.0.md#自动备份与巡检) · [终端命令](OPERATIONS.md#终端命令) |
| 管理文件、核对引文、恢复文档 | [资料与附件](OPERATIONS.md#资料与附件) · [盘点与清理预览](OPERATIONS.md#附件存储盘点) · [修订历史](OPERATIONS.md#恢复单篇文档) · [回收站](OPERATIONS.md#回收站) |
| 编辑、引用、来源与回滚 | [Web 交互](design/web.md) |
| SQLite、Markdown 导出与检索 | [存储设计](design/storage.md) |
| Agent 工具与操作规范 | [远程 MCP 草案](design/mcp.md) · [资料收录与引文示例](design/mcp.md#资料收录与引文示例) · [Skill 设计](design/skills.md) |
| Agent 如何从搜索回查证据 | [一次交接示例](design/mcp.md#搜索时取回交接依据) · [MCP 调用次数与返回量](SEARCH-QUALITY.md#agent-知识复用) |
| 复测中文检索和严格匹配 | [检索质量基线与局限](SEARCH-QUALITY.md) · [搜索示例](USER-GUIDE.md#搜索纠错和回看) |
| 估计检索、备份与导出的成本 | [三档规模对照](PERFORMANCE.md) · [分支筛选与深层检索](PERFORMANCE.md#复审后的测量) · [附件引用与盘点](PERFORMANCE.md#附件引用与盘点) · [带附件的本机容量基线](PLAN-1.0.0.md#本机容量基线) |
| 认证、部署、备份与迁移 | [部署设计](design/deployment.md) |

设计文档描述目标行为，不能作为已交付清单。开发和验证规则见[开发指南](../AGENTS.md)。所有者在授权后才应向客户端开放个人资料。
